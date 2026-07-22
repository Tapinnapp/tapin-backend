// ─────────────────────────────────────────────────────────────
// src/index.ts
// Entry point. Wires together:
//   - Express HTTP server
//   - Socket.io WebSocket server
//   - PostgreSQL database
//   - Redis
//   - Spotify polling service
//   - All routes
// ─────────────────────────────────────────────────────────────

import 'dotenv/config';
import http from 'http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

import { initDB } from './db';
import { connectRedis } from './db/redis';
import { logger } from './middleware/logger';
import { spotifyAuthRouter } from './auth/spotifyAuth';
import { spotifyRouter } from './spotify/routes';
import { createSocketServer } from './realtime/socketServer';
import { initPollingService, resumePollingOnStartup } from './spotify/pollingService';

async function main() {
  // ── Express App ──
  const app = express();

  app.use(helmet());
  app.use(cors({
    origin: process.env.FRONTEND_URL,
    credentials: true,
  }));
  app.use(express.json());

  // Rate limiting — protect Spotify OAuth endpoints especially
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use(limiter);

  // ── Routes ──
  app.use('/auth/spotify', spotifyAuthRouter);
  app.use('/spotify', spotifyRouter);

  app.get('/health', (_, res) => res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  }));

  // ── HTTP + WebSocket Server ──
  const httpServer = http.createServer(app);
  const io = createSocketServer(httpServer);

  // ── Database Connections ──
  await connectRedis();
  await initDB();

  // ── Polling Service ──
  initPollingService(io);
  await resumePollingOnStartup();

  // ── Start ──
  const PORT = process.env.PORT || 3000;
  httpServer.listen(PORT, () => {
    logger.info(`Tap In server running on port ${PORT}`);
    logger.info(`Environment: ${process.env.NODE_ENV}`);
  });

  // ── Graceful Shutdown ──
  process.on('SIGTERM', async () => {
    logger.info('SIGTERM received — shutting down gracefully');
    httpServer.close(() => process.exit(0));
  });
}

main().catch((err) => {
  logger.error('Failed to start server', err);
  process.exit(1);
});
