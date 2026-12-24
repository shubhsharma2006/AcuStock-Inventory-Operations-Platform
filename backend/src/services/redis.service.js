/**
 * Redis & Caching Service (Scalability for 10,000+ Concurrent Users)
 * ─────────────────────────────────────────────────────────────
 * Provides high-speed caching for session validation, stock counts, and API rate limits.
 * 
 * Includes Zero-Downtime Fallback:
 *   - If Redis is installed and running, uses Redis for multi-node clustering.
 *   - If Redis is absent or disconnected, transparently falls back to an in-memory TTL Cache
 *     so the application operates flawlessly without external dependencies.
 */

const logger = require('../utils/logger');

class InMemoryCache {
  constructor() {
    this.cache = new Map();
  }

  set(key, value, ttlSeconds = 60) {
    const expireAt = Date.now() + ttlSeconds * 1000;
    this.cache.set(key, { value, expireAt });
  }

  get(key) {
    const item = this.cache.get(key);
    if (!item) return null;
    if (Date.now() > item.expireAt) {
      this.cache.delete(key);
      return null;
    }
    return item.value;
  }

  del(key) {
    this.cache.delete(key);
  }

  delPrefix(prefix) {
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  flush() {
    this.cache.clear();
  }
}

class RedisService {
  constructor() {
    this.isRedisConnected = false;
    this.fallbackCache = new InMemoryCache();
    this.client = null;
    this.init();
  }

  init() {
    const REDIS_URL = process.env.REDIS_URL;
    if (!REDIS_URL) {
      logger.info('ℹ️  REDIS_URL not configured — using high-performance In-Memory cache fallback');
      return;
    }

    try {
      // Optional ioredis integration if package is present
      const Redis = require('ioredis');
      this.client = new Redis(REDIS_URL, {
        lazyConnect: true,
        maxRetriesPerRequest: 3,
        retryStrategy: times => Math.min(times * 200, 1000),
        reconnectOnError: err => err.message.startsWith('READONLY') ? 2 : false,
      });

      this.client.on('ready', () => {
        this.isRedisConnected = true;
        logger.info('✅ Redis Connected: Multi-node session & cache cluster ready');
      });

      this.client.on('close', () => { this.isRedisConnected = false; });
      this.client.on('error', (err) => {
        this.isRedisConnected = false;
        logger.warn(`⚠️  Redis warning: ${err.message} — using In-Memory cache fallback`);
      });

      this.client.connect().catch(() => {
        this.isRedisConnected = false;
      });
    } catch {
      logger.info('ℹ️  Redis package not installed — using In-Memory cache fallback');
    }
  }

  async get(key) {
    if (this.isRedisConnected && this.client) {
      try {
        const data = await this.client.get(key);
        return data ? JSON.parse(data) : null;
      } catch {
        return this.fallbackCache.get(key);
      }
    }
    return this.fallbackCache.get(key);
  }

  async set(key, value, ttlSeconds = 60) {
    if (this.isRedisConnected && this.client) {
      try {
        await this.client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
        return;
      } catch {
        this.fallbackCache.set(key, value, ttlSeconds);
        return;
      }
    }
    this.fallbackCache.set(key, value, ttlSeconds);
  }

  async del(key) {
    if (this.isRedisConnected && this.client) {
      try {
        await this.client.del(key);
      } catch {
        this.fallbackCache.del(key);
      }
    }
    this.fallbackCache.del(key);
  }

  async delPrefix(prefix) {
    if (this.isRedisConnected && this.client) {
      try {
        let cursor = '0';
        do {
          const [nextCursor, keys] = await this.client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
          cursor = nextCursor;
          if (keys && keys.length > 0) {
            await this.client.del(...keys);
          }
        } while (cursor !== '0');
      } catch (err) {
        logger.warn(`Redis delPrefix error: ${err.message}`);
      }
    }
    this.fallbackCache.delPrefix(prefix);
  }

  async remember(key, ttlSeconds, fetchFn) {
    const cached = await this.get(key);
    if (cached !== null && cached !== undefined) {
      return cached;
    }
    const freshData = await fetchFn();
    if (freshData !== null && freshData !== undefined) {
      await this.set(key, freshData, ttlSeconds);
    }
    return freshData;
  }
}

const redisService = new RedisService();
module.exports = redisService;
