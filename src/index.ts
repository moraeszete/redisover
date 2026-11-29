import { RedisOver } from './RedisOver';
import './types/index'

// `export =` gives TypeScript the real CommonJS shape: `require('redisover')` IS the class.
// The namespace merged with the class (see RedisOver.ts) types the aliases below, so
// `import RedisOver from`, `import { RedisOver } from`, `import * as ns from` and
// `import RedisOver = require()` all work as a value (`new`) and as a type.
export = RedisOver;

// Runtime aliases (unchanged since 2.2.0), attached to the class itself because TypeScript emits
// `module.exports = RedisOver` at the very end of this file.
Object.defineProperty(RedisOver, '__esModule', { value: true });
Object.assign(RedisOver, { RedisOver, default: RedisOver });

// Static hints for Node's cjs-module-lexer, which reads these assignments to build the ESM view of
// this module (`import { RedisOver } from 'redisover'` in .mjs). The object they write to is replaced
// right after by `export =`; the real values come from the lines above.
Object.defineProperty(module.exports, '__esModule', { value: true });
module.exports.RedisOver = RedisOver;
