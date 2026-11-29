# Changelog

All notable changes to `redisover` are documented here. The project follows [semver](https://semver.org/).

## 2.2.0

### Added

- `getOrSet(key, fn, ttl?, options?)`: optional distributed lock against cache stampedes (`{ lock: true }`). On a miss, only one caller across all processes runs `fn`, and the others wait for the cached value. It is opt-in, so calls without the 4th argument behave as before. See the README, "Cache stampede protection".
- `new RedisOver({ url })`: connect with a `redis://` / `rediss://` URL (`rediss://` enables TLS).
- README: "Production: multiple app instances" (one RedisOver per process, stampede lock, TLS).

### Changed

- **All ioredis options in `config.options` are now passed through** (`tls`, `retryStrategy`, `connectTimeout`, `maxRetriesPerRequest`, `lazyConnect`, `path`, ...). Up to 2.1.0 only `host`, `port`, `db`, `username` and `password` were used and everything else was silently dropped. If you were passing other options without effect, they now take effect.
- The ioredis `keyPrefix` option is still ignored, now with a `console.warn`. Use `prefix` instead.
- `keys()` hides the internal lock keys (`<prefix>:__redisover_lock__:*`). `clear()` deletes them, but they don't count toward its return value.
- `engines.node` is now `>=20.0.0`, matching the requirement of the `ioredis` 6 dependency (already used by 2.1.0).
- Dependencies: `ioredis` ^6.1.0, `@types/node` ^26.6.11.

### Fixed

- CommonJS: `require('redisover').RedisOver` and `.default` were `undefined`, so `import { RedisOver } from 'redisover'` compiled to CommonJS failed with "RedisOver is not a constructor". All import styles now work, and `require('redisover')` still returns the class.
- TypeScript types: the package is now typed with `export =` plus a namespace merged with the class, which matches the CommonJS runtime. `import X = require('redisover')`, `import { RedisOver }` / `ns.RedisOver` used as a **type** (`let r: RedisOver`) and the default import in ESM files (node16/nodenext `.mts`) used to fail and now compile. Every combination that compiled before still compiles, including without `esModuleInterop` (verified on TS 5.9, 6.0 and 7.0). The runtime is unchanged.
- Publishing: a `prepack` check blocks `npm pack` / `npm publish` when a local-only `README.local*` file is present, since npm always ships root `README*` files whatever `files` and `.npmignore` say.
