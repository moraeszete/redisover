# RedisOver

[![npm version](https://badge.fury.io/js/redisover.svg)](https://www.npmjs.com/package/redisover)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue.svg)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**One Redis server for N projects** — with namespaced keys, JSON serialization, and cache helpers.

Simple, but powerful. Built on top of [ioredis](https://github.com/luin/ioredis).

- **Namespaced keys:** each app gets a `prefix`, and `keys()` / `clear()` only touch that app's keys.
- **JSON in, JSON out:** `set()` serializes, `get()` parses and validates. Corrupted values come back as `null` instead of throwing.
- **`getOrSet()` cache helper:** cache-aside in one call, with an optional distributed lock against cache stampedes.
- **Production-ready connection:** every ioredis option is passed through (TLS, retries, timeouts), and `redis://` / `rediss://` URLs work.
- **TypeScript first:** typed API with JSDoc, usable from CommonJS, ESM and TypeScript in every import style.

## The idea

Redis has a single shared keyspace. If two apps use the same key (`user:123`), one overwrites the other.

RedisOver fixes that: give each project a `prefix`, and every key is automatically namespaced. All your projects can share one Redis server without ever colliding.

![One Redis, multiple apps](./assets/architecture.svg)

```typescript
const authRedis = new RedisOver({
  options: { host: 'localhost', port: 6379 },
  prefix: 'auth-app',
});

const billingRedis = new RedisOver({
  options: { host: 'localhost', port: 6379 },
  prefix: 'billing-app',
});

await authRedis.set('user:123', { role: 'admin' });
await billingRedis.set('user:123', { plan: 'pro' });

// Same Redis, zero conflicts:
// auth-app:user:123
// billing-app:user:123
```

### Why not just…

| Option | Trade-off |
|---|---|
| **One Redis per app** | Full isolation, but N containers to run, monitor and pay for, even when most apps only cache a little. |
| **Redis logical databases (`SELECT 0..15`)** | Limited to 16 by default, shared memory limits anyway, and not supported by Redis Cluster (it only has db 0). |
| **ioredis `keyPrefix`** | It prefixes commands but not `SCAN` / `KEYS` patterns, so you can't reliably list or clear "everything of app X". |
| **RedisOver `prefix`** | One Redis, one database, keys grouped by app, and namespace-aware `keys()` / `clear()`. Combine it with Redis ACLs for enforced isolation (see below). |

## Install

```bash
npm install redisover
```

## Quick Start

```typescript
import { RedisOver } from 'redisover';

const redis = new RedisOver({
  options: { host: 'localhost', port: 6379 },
  prefix: 'my-app', // every key becomes "my-app:<key>"
});

// Smart set: values are serialized to JSON automatically
await redis.set('user:123', { name: 'John Doe', age: 30 }, 60); // TTL: 60s

// Smart get: values come back already parsed
const user = await redis.get('user:123'); // { name: 'John Doe', age: 30 }

await redis._close();
```

### Object keys? No problem

Keys don't have to be strings — pass an object and RedisOver flattens it for you:

```typescript
await redis.set({ type: 'user', id: 123 }, { name: 'Jane Doe' });
// stored as "my-app:type_user:id_123"

const jane = await redis.get({ type: 'user', id: 123 });
```

### Get-or-set in one call: `getOrSet()`

`getOrSet()` checks Redis first. On a cache hit, it returns the parsed value without running the factory. On a miss, it calls the factory, stores its result, and returns it:

```typescript
const report = await redis.getOrSet(
  'report',
  async () => ({ total: 42 }),
  3600, // optional TTL in seconds, applied when the value is created
);
```

If a cached value is not valid JSON, `getOrSet()` treats it as a miss and replaces it with the factory result. Errors thrown by the factory are passed to the caller and are not cached.

The full flow, including the optional lock described in [Production](#production-multiple-app-instances):

![How getOrSet works](./assets/getOrSet-flowchart.svg)

### What gets stored

Values go through `JSON.stringify` on the way in and `JSON.parse` on the way out, so a few types don't round-trip:

- `Date` comes back as an ISO string. Convert it yourself (`new Date(value)`).
- `Map` and `Set` become `{}`. Store `[...map]` / `[...set]` instead.
- `BigInt` throws on serialization. Store it as a string.
- `undefined` properties and functions are dropped.

TTLs are always in **seconds** (`EX`). A key written without a TTL never expires, so give cache entries a TTL.

## Production: multiple app instances

A typical deployment runs several instances of the same app (4–5 processes or pods) against one Redis container. Three things matter there.

### One RedisOver per process

Every `new RedisOver()` opens a **new connection**. Create it **once per process** (one per prefix) and reuse it — never one per request or job, or each instance will keep opening connections until Redis hits `maxclients`.

```typescript
// redis.ts — a singleton module: Node caches it, so every import shares one connection
import { RedisOver } from 'redisover';

export const redis = new RedisOver({
  url: process.env.REDIS_URL, // e.g. redis://redis:6379/0
  prefix: 'my-app',
});
```

```typescript
// anywhere else
import { redis } from './redis';

app.get('/users/:id', async (req, res) => {
  res.json(await redis.get(`user:${req.params.id}`));
});
```

With 5 instances you get 5 connections in total, not one per request. Call `redis._close()` once, on shutdown (e.g. on `SIGTERM`).

### Cache stampede protection: `getOrSet(..., { lock: true })`

On a cache miss, every instance that asks for the same key at the same time would run the factory. That is a *cache stampede*: right after a deploy, or when a hot key expires, 5 pods run the same expensive query at once. Pass `{ lock: true }` as the 4th argument to make only one of them do it:

![Cache stampede with and without the lock](./assets/stampede.svg)

```typescript
const report = await redis.getOrSet(
  'report',
  () => db.buildExpensiveReport(),
  3600,
  { lock: true, lockTimeoutMs: 10_000, waitTimeoutMs: 10_000, pollIntervalMs: 50 },
);
```

- The caller that wins `SET <prefix>:__redisover_lock__:<key> <token> NX PX <lockTimeoutMs>` runs `fn`, caches the result and releases the lock with a compare-and-delete Lua script (it never deletes a lock that is no longer its own, e.g. after it expired and someone else took it).
- The others poll the key every `pollIntervalMs` and return the value as soon as it appears. After `waitTimeoutMs` they run `fn` themselves, so nobody waits forever.
- If `fn` throws, the lock is released, the error goes to that caller and nothing is cached. A waiting caller may then take the lock and try `fn` again.
- `lockTimeoutMs` (default `10000`) is the lock's auto-expiry, so a crashed holder cannot block the key. Set it above the usual run time of `fn`. `waitTimeoutMs` defaults to `lockTimeoutMs`.

The lock is **opt-in**. Without the 4th argument, `getOrSet` works as before. Turning it on costs an extra round trip on misses (hits are unchanged), and the per-call option lets you use it only on keys that are expensive to compute.

Lock keys live under the instance's prefix (`<prefix>:__redisover_lock__:<key>`) and expire on their own. `keys()` leaves them out. `clear()` deletes them along with the namespace but doesn't count them in its return value. Don't use `__redisover_lock__` as a key segment yourself.

### Connection options, URL and TLS

Everything in `options` goes to ioredis as-is (`tls`, `retryStrategy`, `connectTimeout`, `maxRetriesPerRequest`, …). Only `port`/`db` get converted to numbers (defaults `6379` and `0`), so values read from env vars work. You can also pass a `url`. `rediss://` turns TLS on, and values in the URL take precedence over the same fields in `options`.

```typescript
// Managed Redis with TLS
export const redis = new RedisOver({
  options: {
    host: process.env.REDIS_HOST,
    port: 6380,
    password: process.env.REDIS_PASSWORD,
    tls: { servername: process.env.REDIS_HOST },
    connectTimeout: 5_000,
    maxRetriesPerRequest: 3,
    retryStrategy: (times) => Math.min(times * 200, 2_000),
  },
  prefix: 'my-app',
});
```

The same with a URL:

```typescript
export const redis = new RedisOver({
  url: process.env.REDIS_URL, // rediss://default:<password>@my-redis.example.com:6380
  options: { connectTimeout: 5_000 },
  prefix: 'my-app',
});
```

The ioredis `keyPrefix` option is **ignored**, with a warning, whether it comes from `options` or from the URL. ioredis doesn't apply it to the `SCAN` patterns used by `keys()`/`clear()`, so use `prefix` instead.

### Enforcing the namespace with Redis ACLs

A prefix keeps apps from colliding by accident, but it doesn't stop a misconfigured app from reading another app's keys. If you need that guarantee, give each app its own Redis user (Redis >= 6) restricted to its prefix:

```
ACL SETUSER auth-app on >strong-password ~auth-app:* +@all -@dangerous +info
```

Then connect with that user (`options: { username: 'auth-app', password: '…' }` or `redis://auth-app:…@host:6379`). The lock keys (`auth-app:__redisover_lock__:*`) stay under the same prefix, so they're covered too. `getOrSet` with `{ lock: true }` releases the lock with `EVAL`, so the user needs scripting commands (`+@scripting` is included in `+@all`). `+info` keeps the ioredis ready check working, since `INFO` is in `@dangerous`.

## API

Every method accepts keys as a `string` **or** a plain `object` (flattened into `field_value` segments).

| Method | What it does |
|---|---|
| `new RedisOver(config?)` | Opens **one** connection to Redis (create one per process and reuse it). `config.options` passes any [ioredis option](https://github.com/luin/ioredis#connect-to-redis) through (`tls`, `retryStrategy`, ...); `config.url` accepts `redis://` / `rediss://`; `config.prefix` namespaces this instance's keys; `config.logging` enables diagnostics (skipped `set()`, lock wait timeouts) |
| `set(key, value, ttl?, onlyIfNew?)` | JSON-serializes and stores a value; `ttl` is in seconds. Overwrites by default; pass `true` for `onlyIfNew` to use Redis `NX`. Returns `'OK'` or `null` if the write was skipped |
| `get<T>(key)` | Returns the JSON-parsed value (typed as `T`), or `null` if missing or invalid JSON |
| `getOrSet<T>(key, fn, ttl?, options?)` | Returns a valid cached value, or calls `fn`, caches its result, and returns it. `fn` can be synchronous or asynchronous. `options.lock: true` makes sure only one caller runs `fn` across all processes on a miss (see [stampede protection](#cache-stampede-protection-getorset--lock-true-)) |
| `deleteKey(key)` | Deletes one key; returns `true` if it existed |
| `exists(key)` | Checks whether one key exists |
| `keys()` | Lists keys matching this instance's namespace |
| `clear()` | Deletes keys matching this instance's namespace using `SCAN`. Returns `true` if anything was deleted |
| `_ping()` | Health check — resolves `'PONG'` |
| `_close()` | Closes the connection gracefully |

`clear()` without a `prefix` matches `*` and deletes **all keys in the selected Redis database**. Use a prefix when sharing a database with other applications.

> Tip: hover any method in your editor — everything is documented with JSDoc, examples included.

## Example: Docker + Kubernetes

[`examples/k8s-demo`](./examples/k8s-demo) runs two apps sharing one Redis, first with Docker Compose and then on Kubernetes (Deployments, StatefulSet, Services, ConfigMaps, Secrets, probes). The step-by-step guide is in Portuguese.

## Requirements

- Node.js >= 20 (required by ioredis 6)
- Redis >= 5

## Contributing

Issues and PRs are welcome on [GitHub](https://github.com/moraeszete/redisover).

## License

[MIT](LICENSE)

---

Made by [Lucas Moraes](https://github.com/moraeszete)
