// ─────────────────────────────────────────────────────────────
// src/db/redis.ts
// Redis client — used for real-time listener presence tracking.
// One shared client instance across the app.
// ─────────────────────────────────────────────────────────────

import Redis from 'ioredis';
import { logger } from '../middleware/logger';

export const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  maxRetriesPerRequest: 3,
  retryStrategy: (times) => {
    // Exponential backoff, max 30 seconds between retries
    const delay = Math.min(times * 500, 30000);
    logger.warn(`Redis retry attempt ${times}, waiting ${delay}ms`);
    return delay;
  },
  lazyConnect: true,
});

redis.on('connect', () => logger.info('Redis connected'));
redis.on('error', (err) => logger.error('Redis error', err));

export async function connectRedis(): Promise<void> {
  await redis.connect();
}
