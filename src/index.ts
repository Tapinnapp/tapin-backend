import 'dotenv/config';
import http from 'http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';

import { initDB } from './db';
import { connectRedis } from './db/redis';
import { logger } from './middleware/logger';
import { spotifyAuthRouter } from './auth/spotifyAuth';
import { spotifyRouter } from './spotify/routes';
import { createSocketServer } from './realtime/socketServer';
import { initPollingService, resumePollingOnStartup } from './spotify/pollingService';

async function main() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({ origin: '*', credentials: true }));
  app.use(express.json());

  app.use('/auth/spotify', spotifyAuthRouter);
  app.use('/spotify', spotifyRouter);

  app.get('/health', (_, res) => res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  }));

  const httpServer = http.createServer(app);
  const io = createSocketServer(httpServer);

  await connectRedis();
  await initDB();

  initPollingService(io);
  await resumePollingOnStartup();

  const PORT = process.env.PORT || 3000;
  httpServer.listen(PORT, () => {
    logger.info(`Tap In server running on port ${PORT}`);
    logger.info(`Environment: ${process.env.NODE_ENV}`);
  });

  process.on('SIGTERM', async () => {
    logger.info('SIGTERM received — shutting down gracefully');
    httpServer.close(() => process.exit(0));
  });
}

main().catch((err) => {
  logger.error('Failed to start server', err);
  process.exit(1);
});