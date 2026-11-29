import Redis, { RedisOptions } from "ioredis";
import { randomBytes } from "crypto";
//const redis = new RedisOver({ host: '127.0.0.1', port: 6379 }, 'myApp');

/** Reserved key segment for `getOrSet` stampede locks: `<prefix>:__redisover_lock__:<key>`. */
const LOCK_SEGMENT = '__redisover_lock__';

/** Deletes the lock only if it still holds our token (never removes another holder's lock). */
const RELEASE_LOCK_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

const DEFAULT_LOCK_TIMEOUT_MS = 10000;
const DEFAULT_POLL_INTERVAL_MS = 50;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const positiveOr = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

export class RedisOver {
  private client: Redis;
  private prefix?: string;
  private logging: boolean;

  /**
   * Creates the instance and opens **one new connection** to Redis.
   *
   * Create **one RedisOver per process** (per prefix) and reuse it everywhere — e.g. export it from a
   * singleton module. Never create one per request/job: every `new RedisOver()` opens another TCP
   * connection, and with several app instances (processes/pods) sharing one Redis that quickly
   * exhausts `maxclients`.
   *
   * ```ts
   * // redis.ts — imported everywhere, created once per process
   * export const redis = new RedisOver({ url: process.env.REDIS_URL, prefix: 'my-app' });
   * ```
   *
   * @param config.options - Any ioredis option (`tls`, `retryStrategy`, `connectTimeout`, ...), passed through
   *   (except `keyPrefix`, which is ignored with a warning — use `prefix`).
   *   `port`/`db` are normalized to numbers (defaults `6379` and `0`).
   * @param config.url - Optional `redis://` / `rediss://` URL. URL values take precedence over `options`.
   * @param config.prefix - Namespace for every key of this instance (`<prefix>:<key>`).
   * @param config.logging - Logs diagnostics to `console.error`.
   */
  constructor(config?: RedisOverConstructor) {
    const raw: RedisOptions = config?.options || {};

    // Pass every ioredis option through (tls, retryStrategy, connectTimeout, ...),
    // keeping the historical normalizations on top.
    const options: RedisOptions = {
      ...raw,
      username: raw.username?.toString() || undefined,
      password: raw.password?.toString() || undefined,
      host: raw.host?.toString(),
      port: raw.port ? Number(raw.port) : 6379,
      db:  raw.db ? Number(raw.db) : 0,
    }
    // ioredis gives the URL precedence over the options object for the same fields.
    this.client = config?.url ? new Redis(config.url, options) : new Redis(options);

    // ioredis' keyPrefix is not applied to SCAN patterns, so it would break keys()/clear() and move
    // existing keys. Versions <= 2.1.0 silently ignored it; keep ignoring it (also when set via the URL).
    const ignoredKeyPrefix = this.client.options.keyPrefix;
    if (ignoredKeyPrefix) {
      this.client.options.keyPrefix = undefined;
      console.warn(`[RedisOver] ioredis option "keyPrefix" ("${ignoredKeyPrefix}") is ignored; use the RedisOver "prefix" option instead.`);
    }
    this.prefix = config?.prefix;
    this.logging = config?.logging ?? false ;
  }

  async _close(): Promise<void> {
    await this.client.quit();
  }

  async _ping(): Promise<string> {
    return this.client.ping();
  }

  /**
   * Builds the key-matching pattern for this instance's namespace.
   */
  private prefixPattern(): string {
    return this.prefix ? `${this.prefix}:*` : '*';
  }

  private flattenKey(keys:string | object): string {
    if(typeof keys === 'object'){
      return Object.entries(keys).map(([key, value]) => `${key}_${value}`).join(':')
    }
    return keys;
  }

  private prefixKey(keys:string | object): any{
    const flat = this.flattenKey(keys);
    const fullKey = this.prefix ? `${this.prefix}:${flat}` : flat;
    return fullKey
  }

  /** Lock key used by `getOrSet({ lock: true })`: `<prefix>:__redisover_lock__:<key>`. */
  private lockKey(keys:string | object): string {
    return this.prefixKey(`${LOCK_SEGMENT}:${this.flattenKey(keys)}`);
  }

  /** True for internal lock keys (hidden from `keys()`). */
  private isLockKey(fullKey: string): boolean {
    return fullKey.startsWith(`${LOCK_SEGMENT}:`) || fullKey.includes(`:${LOCK_SEGMENT}:`);
  }

  /** Reads and parses a cached value. Corrupt JSON counts as a miss. */
  private async readCached(finalKey: string, logCorrupt: boolean): Promise<SafeParse> {
    const cached = await this.client.get(finalKey);
    if (cached === null) return { ok: false, value: null };
    const parsed = this.safeParse(cached);
    if (!parsed.ok && logCorrupt) {
      // Corrupt value: treat as a miss — set() overwrites it
      console.error(`[RedisOver] Cached value is not valid JSON for key: ${finalKey} — regenerating`);
    }
    return parsed;
  }

  /** Compare-and-delete: releases the lock only if `token` still owns it. Never throws. */
  private async releaseLock(lockKey: string, token: string): Promise<void> {
    try {
      await this.client.eval(RELEASE_LOCK_SCRIPT, 1, lockKey, token);
    } catch (err) {
      // The lock still expires on its own (PX); don't mask the caller's result/error.
      if (this.logging) console.error(`[RedisOver] Failed to release lock ${lockKey}:`, err);
    }
  }

  /**
   * Safely validates and parses a raw Redis string with `JSON.parse`.
   *
   * @returns `{ ok: true, value }` when parseable, `{ ok: false, value: null }` otherwise.
   */
  private safeParse(raw: string): SafeParse {
    try {
      return { ok: true, value: JSON.parse(raw) };
    } catch {
      return { ok: false, value: null };
    }
  }

  /**
   * Stores a JSON-serialized value in Redis. **Overwrites existing keys by default.**
   *
   * Set `onlyIfNew: true` to only write when the key does not exist yet (Redis `NX`). If `false` or omitted, the key value is overwritten.
   *
   * @param key - A string key, or a plain object flattened into `field_value` segments.
   * @param value - Any JSON-serializable value.
   * @param ttl - Optional time-to-live in seconds. Omit for no expiration.
   * @param onlyIfNew - Defaults to `false`.
   * @returns `'OK'` on success, or `null` if the write was skipped (`onlyIfNew` and key exists) or failed.
   *
   */
  async set(key:string | object, value: any, ttl?: number, onlyIfNew: boolean = false): Promise<string | null>{
    const finalKey = this.prefixKey(key);
    const payload = JSON.stringify(value);
    let result: string | null;

    if (ttl && onlyIfNew) {
      result = await this.client.set(finalKey, payload, 'EX', ttl, 'NX');
    } else if (ttl) {
      result = await this.client.set(finalKey, payload, 'EX', ttl);
    } else if (onlyIfNew) {
      result = await this.client.set(finalKey, payload, 'NX');
    } else {
      result = await this.client.set(finalKey, payload);
    }

    if (result === 'OK') return result;
    if (this.logging) console.error(`[RedisOver] Set skipped or failed for key: ${finalKey}`);
    return null;
  }
  
  /**
   * Retrieves a value from Redis, validating it is JSON-parseable first.
   *
   * @typeParam T - Expected shape of the stored value (defaults to `any`).
   * @param key - A string key, or a plain object (flattened).
   * @returns The parsed value typed as `T`, or `null` if the key is missing or the stored value is not valid JSON.
   *
   */
  async get<T = any>(key:string | object): Promise<T | null> {
    const finalKey = this.prefixKey(key);
    const result = await this.client.get(finalKey);
    if (result === null) return null;

    const parsed = this.safeParse(result);
    if (!parsed.ok) {
      console.error(`[RedisOver] Cached value is not valid JSON for key: ${finalKey}`);
      return null;
    }
    return parsed.value;
  }

  /**
   * Checks Redis first and validates the cached value is JSON-parseable:
   * - **Hit (valid JSON)**: returns the cached value.
   * - **Hit (corrupt/unparseable)**: treated as a miss - value is overwritten.
   * - **Miss**: runs `fn()`, stores the result via (with optional TTL), and returns it.
   *
   * Errors thrown by `fn` propagate to the caller — nothing is cached in that case.
   *
   * **Stampede protection** (`options.lock: true`, opt-in): on a miss, only the caller that acquires a
   * distributed lock (`SET <prefix>:__redisover_lock__:<key> <token> NX PX <lockTimeoutMs>`) runs `fn()`;
   * every other caller — in this or any other process — polls the key until the value appears.
   * If it does not appear within `waitTimeoutMs`, the waiter runs `fn()` itself (it never blocks forever).
   * The lock is released with a compare-and-delete script, so a holder never deletes someone else's lock.
   * If `fn` throws, the lock is released and the error propagates; a waiter may then acquire the lock and retry.
   *
   * @param key - A string key, or a plain object (flattened).
   * @param fn - Factory that produces the value on cache miss (e.g. an expensive DB query). Only executed when needed.
   * @param ttl - Optional time-to-live in seconds, applied only when the value is created.
   * @param options - Optional `{ lock, lockTimeoutMs, waitTimeoutMs, pollIntervalMs }`. Without `lock: true` behaves as before.
   * @returns The cached value on hit, or the fresh value produced by `fn` on miss.
   *
   * @example
   * const user = await redis.getOrSet(`user:${id}`, () => db.users.find(id), 60, { lock: true });
   */
  async getOrSet<T = any>(key:string | object, fn: () => Promise<T> | T, ttl?: number, options?: GetOrSetOptions): Promise<T> {
    const finalKey = this.prefixKey(key);
    const cached = await this.readCached(finalKey, true);
    if (cached.ok) return cached.value as T;

    if (!options?.lock) {
      const fresh = await fn(); // MISS: run the expensive factory
      await this.set(key, fresh, ttl);
      return fresh;
    }
    return this.getOrSetLocked(key, finalKey, fn, ttl, options);
  }

  private async getOrSetLocked<T>(
    key: string | object,
    finalKey: string,
    fn: () => Promise<T> | T,
    ttl: number | undefined,
    options: GetOrSetOptions,
  ): Promise<T> {
    const lockTimeoutMs = positiveOr(options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS);
    const waitTimeoutMs = positiveOr(options.waitTimeoutMs, lockTimeoutMs);
    const pollIntervalMs = positiveOr(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
    const lockKey = this.lockKey(key);
    const token = randomBytes(16).toString('hex');
    const deadline = Date.now() + waitTimeoutMs;

    for (;;) {
      const acquired = await this.client.set(lockKey, token, 'PX', lockTimeoutMs, 'NX');
      if (acquired === 'OK') {
        try {
          // Another holder may have filled the cache between our read and the acquire.
          const again = await this.readCached(finalKey, false);
          if (again.ok) return again.value as T;

          const fresh = await fn();
          await this.set(key, fresh, ttl);
          return fresh;
        } finally {
          await this.releaseLock(lockKey, token);
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(pollIntervalMs, remaining));

      const polled = await this.readCached(finalKey, false);
      if (polled.ok) return polled.value as T;
    }

    // Fallback: the holder took too long (or died). Never wait forever — compute it ourselves.
    if (this.logging) console.error(`[RedisOver] Lock wait timed out for key: ${finalKey} — running fn without the lock`);
    const fresh = await fn();
    await this.set(key, fresh, ttl);
    return fresh;
  }

  /**
   * Deletes a single key from Redis.
   *
   * @param key - The key to delete (string or plain object, flattened like in `set`).
   * @returns `true` if the key was deleted, `false` if it did not exist.
   */
  async deleteKey(key:string | object): Promise<boolean> {
    const finalKey = this.prefixKey(key);
    const result = await this.client.del(finalKey);
    return result > 0;
  }

  /**
   * Deletes **all** keys in this instance's namespace (matching `"<prefix>:*"` pattern).
   *
   * Uses non-blocking iteration, deleting in batches.
   * If there is no prefix, this wipes every key in the current DB.
   * In-flight `getOrSet` locks (`<prefix>:__redisover_lock__:*`) are deleted too; this is harmless
   * (a waiter may simply acquire a new lock) and they are not counted in the return value.
   *
   * @returns `true` if at least one key was deleted, `false` otherwise.
   */
  async clear(): Promise<boolean> {
    let deleted = 0;
    let cursor = '0';
    do {
      const [next, batch] = await this.client.scan(cursor, 'MATCH', this.prefixPattern(), 'COUNT', 100);
      cursor = next;
      // Lock keys are internal: delete them, but only report user data as "deleted".
      const data = batch.filter((k) => !this.isLockKey(k));
      const locks = batch.filter((k) => this.isLockKey(k));
      if (data.length > 0) deleted += await this.client.del(...data);
      if (locks.length > 0) await this.client.del(...locks);
    } while (cursor !== '0');
    return deleted > 0;
  }

  /**
   * Lists all keys in this instance's namespace (matching `"<prefix>:*"` pattern).
   * Internal `getOrSet` lock keys (`...:__redisover_lock__:...`) are omitted.
   * @returns An array with every key under the current prefix.
   */
  async keys(): Promise<string[]> {
    const found: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await this.client.scan(cursor, 'MATCH', this.prefixPattern(), 'COUNT', 100);
      cursor = next;
      found.push(...batch.filter((k) => !this.isLockKey(k)));
    } while (cursor !== '0');
    return found;
  }

  /**
   * Checks whether a key exists in Redis.
   *
   * @param key - The key to check (string or plain object).
   * @returns `true` if the key exists, `false` otherwise.
   */
  async exists(key:string | object): Promise<boolean> {
    const finalKey = this.prefixKey(key);
    const result = await this.client.exists(finalKey);
    return result > 0;
  }
}

/**
 * Type-level mirror of the runtime aliases set in `index.ts` (`RedisOver.RedisOver` and
 * `RedisOver.default`). Emits no code. It lets every import style resolve to the class as a value and a type:
 * `import { RedisOver }`, `ns.RedisOver`, `import X = require()` and, without `esModuleInterop`, `import X from`.
 */
export declare namespace RedisOver {
  const _RedisOver: typeof RedisOver;
  type _RedisOver = RedisOver;
  export { _RedisOver as RedisOver, _RedisOver as default };
}
