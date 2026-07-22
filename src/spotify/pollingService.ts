// ─────────────────────────────────────────────────────────────
// src/spotify/pollingService.ts
// THE HEARTBEAT OF TAP IN.
//
// This service runs continuously on the server.
// For every fan who has Tap In Mode enabled, it polls Spotify
// every ~12 seconds to see what they're listening to.
//
// When a fan is detected listening to an artist's track:
//   1. Their presence is written to Redis (fast, real-time)
//   2. The stream is recorded in PostgreSQL (permanent data asset)
//   3. A WebSocket event fires to the artist's dashboard
//
// Architecture note:
// In production with 100k+ users, this should be moved to a
// dedicated worker process (or AWS Lambda + SQS) so it doesn't
// run in the same process as the API server.
// ─────────────────────────────────────────────────────────────

import { getCurrentlyPlaying } from './client';
import { redis } from '../db/redis';
import { db, recordStream, getSuperfanScore } from '../db';
import { logger } from '../middleware/logger';
import { REDIS_KEYS, ListenerEvent, SOCKET_EVENTS } from '../types';
import { Server as SocketServer } from 'socket.io';

// How long (seconds) a listener entry lives in Redis before expiring.
// Set slightly longer than the poll interval so a single missed poll
// doesn't immediately evict the listener from the dashboard.
const LISTENER_TTL_SECONDS = 35;

// Map of userId → intervalId for active polling loops
const activePollers = new Map<string, NodeJS.Timeout>();

// Socket.io server reference (injected at startup)
let io: SocketServer;

export function initPollingService(socketServer: SocketServer): void {
  io = socketServer;
  logger.info('Polling service initialised');
}

// ─── Start Polling for a User ─────────────────────────────────
// Called when:
//   - A user enables Tap In Mode
//   - The server restarts (re-loads all active users from DB)
//
// Immediately runs one poll, then repeats on the interval.

export async function startPollingUser(userId: string): Promise<void> {
  if (activePollers.has(userId)) {
    logger.debug('Polling already active for user', { user_id: userId });
    return;
  }

  logger.info('Starting Spotify polling for user', { user_id: userId });

  // Run immediately, then on interval
  await pollUser(userId);

  const interval = setInterval(
    () => pollUser(userId),
    parseInt(process.env.SPOTIFY_POLL_INTERVAL_MS || '12000', 10)
  );

  activePollers.set(userId, interval);
}

// ─── Stop Polling for a User ──────────────────────────────────
// Called when:
//   - User disables Tap In Mode
//   - User disconnects Spotify
//   - User closes the app (detected via WebSocket disconnect)

export async function stopPollingUser(userId: string): Promise<void> {
  const interval = activePollers.get(userId);
  if (!interval) return;

  clearInterval(interval);
  activePollers.delete(userId);

  // Remove from Redis — they disappear from artist dashboards immediately
  await removeListenerFromRedis(userId);

  logger.info('Stopped Spotify polling for user', { user_id: userId });
}

// ─── Core Poll Function ───────────────────────────────────────
// Runs every SPOTIFY_POLL_INTERVAL_MS for each active user.

async function pollUser(userId: string): Promise<void> {
  try {
    // 1. Get what they're currently playing from Spotify
    const track = await getCurrentlyPlaying(userId);

    if (!track || !track.is_playing) {
      // Not playing anything — remove from active listeners
      await removeListenerFromRedis(userId);
      return;
    }

    // 2. Load user profile (name, avatar, tap_in_mode, location)
    const userResult = await db.query(
      'SELECT id, display_name, avatar_url, tap_in_mode FROM users WHERE id = $1',
      [userId]
    );

    if (userResult.rows.length === 0) return;
    const user = userResult.rows[0];

    // 3. Get their superfan score for this artist
    const totalStreams = await getSuperfanScore(userId, track.artist_id);

    // 4. Build the listener event that goes to the artist dashboard
    const listenerEvent: ListenerEvent = {
      user_id: userId,
      display_name: user.display_name,
      avatar_url: user.avatar_url,
      track,
      tap_in_mode: user.tap_in_mode,
      total_streams: totalStreams,
      listening_since: new Date(),
      timestamp: new Date(),
    };

    // 5. Write to Redis with TTL
    //    Key: listener:active:{userId}
    //    Value: full listener event JSON
    //    TTL: 35 seconds (refreshed every poll)
    await redis.setex(
      REDIS_KEYS.activeListener(userId),
      LISTENER_TTL_SECONDS,
      JSON.stringify(listenerEvent)
    );

    // 6. Add to artist's listener set in Redis
    //    Key: artist:listeners:{artistSpotifyId}
    //    Value: set of user IDs currently listening
    await redis.sadd(REDIS_KEYS.artistListeners(track.artist_id), userId);
    await redis.expire(REDIS_KEYS.artistListeners(track.artist_id), LISTENER_TTL_SECONDS);

    // 7. Fire WebSocket event to artist's dashboard room
    //    Artists join a room named after their Spotify artist ID
    if (io) {
      io.to(`artist:${track.artist_id}`).emit(
        SOCKET_EVENTS.LISTENER_UPDATE,
        listenerEvent
      );
    }

    // 8. Record the stream in PostgreSQL (the data asset)
    //    We check if this is a NEW track vs still listening to the same one
    //    to avoid recording the same stream 10 times in a row
    await maybeRecordStream(userId, track);

    logger.debug('Poll complete', {
      user_id: userId,
      track: track.track_name,
      artist: track.artist_name,
    });

  } catch (err) {
    logger.error('Poll failed for user', { user_id: userId, err });
  }
}

// ─── Deduplication: Only Record Each Play Once ────────────────
// Spotify polls happen every 12 seconds. We only want ONE stream
// record per song play, not one every 12 seconds.
//
// Strategy: Store the last recorded track ID in Redis.
// If it matches current track, skip the DB write.

async function maybeRecordStream(
  userId: string,
  track: { spotify_track_id: string; artist_id: string; track_name: string; artist_name: string; duration_ms: number }
): Promise<void> {
  const lastTrackKey = `lasttrack:${userId}`;
  const lastTrackId = await redis.get(lastTrackKey);

  if (lastTrackId === track.spotify_track_id) {
    return; // Already recorded this play
  }

  // New track detected — record it
  await recordStream(
    userId,
    track.artist_id,
    track.spotify_track_id,
    track.track_name,
    track.artist_name,
    track.duration_ms
  );

  // Store this track ID with TTL of ~song duration + buffer
  // This ensures repeat plays of the same song ARE recorded
  const ttl = Math.floor(track.duration_ms / 1000) + 30;
  await redis.setex(lastTrackKey, ttl, track.spotify_track_id);
}

// ─── Remove Listener from Redis ───────────────────────────────

async function removeListenerFromRedis(userId: string): Promise<void> {
  // Get the listener record first so we know which artist set to remove from
  const listenerJson = await redis.get(REDIS_KEYS.activeListener(userId));

  if (listenerJson) {
    const listener: ListenerEvent = JSON.parse(listenerJson);
    const artistId = listener.track.artist_id;

    // Remove from artist's listener set
    await redis.srem(REDIS_KEYS.artistListeners(artistId), userId);

    // Notify artist dashboard that this fan left
    if (io) {
      io.to(`artist:${artistId}`).emit(SOCKET_EVENTS.LISTENER_LEFT, { user_id: userId });
    }
  }

  // Delete the listener entry
  await redis.del(REDIS_KEYS.activeListener(userId));
}

// ─── Load Active Users on Startup ────────────────────────────
// When the server restarts, resume polling for all users
// who have Tap In Mode enabled and a connected Spotify account.

export async function resumePollingOnStartup(): Promise<void> {
  const result = await db.query(
    `SELECT u.id
     FROM users u
     INNER JOIN spotify_tokens st ON st.user_id = u.id
     WHERE u.tap_in_mode = TRUE
       AND u.role = 'fan'`
  );

  logger.info(`Resuming polling for ${result.rows.length} users on startup`);

  // Stagger startup polls to avoid hammering Spotify all at once
  for (let i = 0; i < result.rows.length; i++) {
    const userId = result.rows[i].id;
    setTimeout(() => startPollingUser(userId), i * 200); // 200ms between each
  }
}

// ─── Tap In Mode Toggle ───────────────────────────────────────
// Called from the API route when a user toggles Tap In Mode on/off

export async function setTapInMode(userId: string, enabled: boolean): Promise<void> {
  await db.query(
    'UPDATE users SET tap_in_mode = $1, updated_at = NOW() WHERE id = $2',
    [enabled, userId]
  );

  if (enabled) {
    await startPollingUser(userId);
  } else {
    await stopPollingUser(userId);
  }
}

// ─── Stats ────────────────────────────────────────────────────
// Useful for a monitoring dashboard

export function getPollingStats(): { active_pollers: number; user_ids: string[] } {
  return {
    active_pollers: activePollers.size,
    user_ids: Array.from(activePollers.keys()),
  };
}
