import { RedisOver as RedisOverClass } from './RedisOver';
import './types/index'

// Export for ESM/TS users
export const RedisOver = RedisOverClass;
export default RedisOverClass;

// Export for CommonJS users: `const RedisOver = require('redisover')`.
// Replacing module.exports drops the named/default exports above, so re-attach them to the class.
// That way `require('redisover').RedisOver`, `import { RedisOver }` and `import RedisOver` keep working too.
if (typeof module !== 'undefined') {
  Object.defineProperty(RedisOverClass, '__esModule', { value: true });
  module.exports = Object.assign(RedisOverClass, {
    RedisOver: RedisOverClass,
    default: RedisOverClass,
  });
}
