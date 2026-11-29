// Small HTTP app that uses RedisOver. Each copy of this app runs with a
// different APP_PREFIX, so several apps can share a single Redis server.
//
// Everything is configured through environment variables, which is how
// Docker and Kubernetes pass configuration to a container.
const http = require('http');
const os = require('os');
const RedisOver = require('redisover');

const PORT = Number(process.env.PORT || 3000);
const PREFIX = process.env.APP_PREFIX || 'demo-app';

// ONE RedisOver per process, created at startup and reused by every request.
// Each `new RedisOver()` opens its own connection to Redis.
//
// Connection: REDIS_URL (redis:// or rediss:// for TLS) wins if set;
// otherwise REDIS_HOST / REDIS_PORT / REDIS_PASSWORD are used.
const redis = new RedisOver({
  url: process.env.REDIS_URL || undefined,
  options: {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT || 6379),
    password: process.env.REDIS_PASSWORD || undefined,
    // Any ioredis option is passed through (since 2.2.0), e.g. a connect timeout:
    connectTimeout: 5000,
  },
  prefix: PREFIX,
  logging: true,
});

// How many times THIS process ran the expensive factory (see /report)
let factoryRuns = 0;

// Every response says which app and which container answered.
// In Kubernetes, os.hostname() is the pod name, so you can watch
// the Service spreading requests across the replicas.
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ app: PREFIX, pod: os.hostname(), ...body }));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : null); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

// Simulates something slow (a database query, an external API...)
function slowReport() {
  factoryRuns += 1;
  return new Promise((resolve) => {
    setTimeout(() => resolve({
      generatedAt: new Date().toISOString(),
      total: Math.round(Math.random() * 1000),
    }), 2000);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const itemMatch = url.pathname.match(/^\/items\/([\w:-]+)$/);

  try {
    // Liveness: "is the process alive?" Never depends on Redis,
    // otherwise a Redis outage would make Kubernetes restart every pod.
    if (url.pathname === '/healthz') return send(res, 200, { status: 'alive' });

    // Readiness: "can I receive traffic?" Depends on Redis.
    if (url.pathname === '/readyz') {
      const pong = await redis._ping();
      return send(res, 200, { status: 'ready', redis: pong });
    }

    if (url.pathname === '/keys' && req.method === 'GET') {
      return send(res, 200, { keys: await redis.keys() });
    }

    if (itemMatch && req.method === 'PUT') {
      const ttl = url.searchParams.get('ttl');
      const result = await redis.set(itemMatch[1], await readBody(req), ttl ? Number(ttl) : undefined);
      return send(res, 200, { key: itemMatch[1], result });
    }

    if (itemMatch && req.method === 'GET') {
      const value = await redis.get(itemMatch[1]);
      return send(res, value === null ? 404 : 200, { key: itemMatch[1], value });
    }

    if (itemMatch && req.method === 'DELETE') {
      return send(res, 200, { key: itemMatch[1], deleted: await redis.deleteKey(itemMatch[1]) });
    }

    // getOrSet: the first call takes ~2s, the next ones (for 30s) come from Redis.
    // With several replicas, { lock: true } makes only ONE pod run slowReport()
    // on a miss; the others wait for the value. Compare with /report?lock=0.
    if (url.pathname === '/report' && req.method === 'GET') {
      const lock = url.searchParams.get('lock') !== '0';
      const started = Date.now();
      let computedHere = false;
      const factory = () => { computedHere = true; return slowReport(); };
      const report = await redis.getOrSet('report', factory, 30, { lock, lockTimeoutMs: 5000 });
      return send(res, 200, {
        report,
        lock,
        computedHere,
        factoryRunsInThisPod: factoryRuns,
        tookMs: Date.now() - started,
      });
    }

    // Removes the cached report so you can repeat the stampede experiment.
    if (url.pathname === '/report' && req.method === 'DELETE') {
      return send(res, 200, { deleted: await redis.deleteKey('report') });
    }

    return send(res, 404, { error: 'not found' });
  } catch (err) {
    return send(res, 503, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`[${PREFIX}] listening on :${PORT} (pod ${os.hostname()})`);
});

// Graceful shutdown: Kubernetes sends SIGTERM before killing a pod.
// We stop accepting connections, finish the in-flight ones and close Redis.
function shutdown(signal) {
  console.log(`[${PREFIX}] ${signal} received, shutting down...`);
  server.close(async () => {
    await redis._close().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
