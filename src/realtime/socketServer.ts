import { Server as HttpServer } from 'http';
import { Server as SocketServer, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import { redis } from '../db/redis';
import { db } from '../db';
import { logger } from '../middleware/logger';
import { SOCKET_EVENTS, REDIS_KEYS, ListenerEvent, JWTPayload } from '../types';
import { startPollingUser } from '../spotify/pollingService';
import { sendTapInNotification } from '../notifications/pushService';

export function createSocketServer(httpServer: HttpServer): SocketServer {
  const io = new SocketServer(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'], credentials: true },
    transports: ['websocket', 'polling'],
    pingInterval: 10000,
    pingTimeout: 5000,
  });

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Authentication required'));
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET!) as JWTPayload;
      socket.data.user = payload;
      next();
    } catch {
      next(new Error('Invalid token'));
    }
  });

  io.on('connection', async (socket: Socket) => {
    const user: JWTPayload = socket.data.user;
    logger.debug('Socket connected', { user_id: user.user_id, role: user.role });

    socket.join(`fan:${user.user_id}`);

    if (user.role === 'fan') {
      const result = await db.query('SELECT tap_in_mode FROM users WHERE id = $1', [user.user_id]);
      if (result.rows[0]?.tap_in_mode) {
        await startPollingUser(user.user_id);
        logger.info('Restarted polling on reconnect', { user_id: user.user_id });
      }
    }

    socket.on(SOCKET_EVENTS.JOIN_ARTIST_ROOM, async (data: { spotify_artist_id: string }) => {
      
      const room = `artist:${data.spotify_artist_id}`;
      socket.join(room);
      logger.info('Artist joined listener room', { user_id: user.user_id, room });
      const snapshot = await getArtistListenerSnapshot(data.spotify_artist_id);
      socket.emit('dashboard:snapshot', snapshot);
    });

    socket.on(SOCKET_EVENTS.TAP_IN_INITIATE, async (data: { fan_user_id: string; spotify_artist_id: string }) => {
      logger.info('TAP_IN_INITIATE received', { fan_user_id: data.fan_user_id });
      
      const listenerJson = await redis.get(REDIS_KEYS.activeListener(data.fan_user_id));
      if (!listenerJson) {
        socket.emit('tapin:error', { message: 'Fan is no longer listening' });
        return;
      }
      const listener: ListenerEvent = JSON.parse(listenerJson);
      const callResult = await db.query(
        `INSERT INTO tapin_calls (artist_user_id, fan_user_id, track_name, status) VALUES ($1, $2, $3, 'pending') RETURNING id`,
        [user.user_id, data.fan_user_id, listener.track.track_name]
      );
      // Send push notification to fan
      const fanResult = await db.query('SELECT fcm_token FROM users WHERE id = $1', [data.fan_user_id]);
      if (fanResult.rows[0]?.fcm_token) {
        await sendTapInNotification(
          fanResult.rows[0].fcm_token,
          user.display_name || 'An artist',
          listener.track.track_name,
          `tapin-${data.fan_user_id}`
        );
      }
      io.to(`fan:${data.fan_user_id}`).emit(SOCKET_EVENTS.TAP_IN_INCOMING, {
        call_id: callResult.rows[0].id,
        artist_user_id: user.user_id,
        track_name: listener.track.track_name,
        artist_name: listener.track.artist_name,
      });
    });

    socket.on(SOCKET_EVENTS.TAP_IN_ACCEPTED, async (data: { call_id: string }) => {
      await db.query(`UPDATE tapin_calls SET status = 'accepted', accepted_at = NOW() WHERE id = $1`, [data.call_id]);
    });

    socket.on(SOCKET_EVENTS.TAP_IN_DECLINED, async (data: { call_id: string }) => {
      await db.query(`UPDATE tapin_calls SET status = 'declined' WHERE id = $1`, [data.call_id]);
    });

    socket.on('disconnect', () => {
      logger.debug('Socket disconnected', { user_id: user.user_id });
    });
  });

  return io;
}

async function getArtistListenerSnapshot(artistSpotifyId: string): Promise<ListenerEvent[]> {
  const listenerIds = await redis.smembers(REDIS_KEYS.artistListeners(artistSpotifyId));
  if (listenerIds.length === 0) return [];
  const pipeline = redis.pipeline();
  for (const userId of listenerIds) pipeline.get(REDIS_KEYS.activeListener(userId));
  const results = await pipeline.exec();
  if (!results) return [];
  const listeners: ListenerEvent[] = [];
  for (const [err, value] of results) {
    if (!err && value) {
      try { listeners.push(JSON.parse(value as string)); } catch {}
    }
  }
  return listeners;
}
