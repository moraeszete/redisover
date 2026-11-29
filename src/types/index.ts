import { RedisOptions } from 'ioredis';

declare global {
  type RedisConfig = {
    host?: string;
    port?: number;
    password?: string;
    db?: number;
  }
  /**
   * Constructor options for the RedisOver class.
   *
   * @property options - Any [ioredis option](https://github.com/luin/ioredis#connect-to-redis)
   *   (`tls`, `retryStrategy`, `connectTimeout`, `maxRetriesPerRequest`, ...). Everything is passed through to ioredis,
   *   except `keyPrefix`, which is ignored (use `prefix`).
   * @property url - Optional connection URL (`redis://` or `rediss://` for TLS). Values in the URL take
   *   precedence over the same fields in `options`.
   * @property prefix - Namespace prefix for all Redis keys managed by this instance.
   * @property logging - Logs diagnostics (skipped writes, lock fallbacks) to `console.error`.
   */
  type RedisOverConstructor = {
    options?: RedisOptions;
    url?: string;
    prefix?: string;
    logging?: boolean;
  }
  /**
   * Options for `getOrSet()`.
   *
   * @property lock - Enables the distributed stampede lock. Defaults to `false` (previous behavior).
   * @property lockTimeoutMs - Lock auto-expiry (`PX`), in ms. Should exceed the usual run time of `fn`. Defaults to `10000`.
   * @property waitTimeoutMs - How long callers that did not get the lock wait for the value before running `fn` themselves. Defaults to `lockTimeoutMs`.
   * @property pollIntervalMs - Interval between checks while waiting, in ms. Defaults to `50`.
   */
  type GetOrSetOptions = {
    lock?: boolean;
    lockTimeoutMs?: number;
    waitTimeoutMs?: number;
    pollIntervalMs?: number;
  }
  type SafeParse = {
    ok: boolean;
    value: any
  }
}

export {};
