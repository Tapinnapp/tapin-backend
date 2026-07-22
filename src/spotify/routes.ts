// ─────────────────────────────────────────────────────────────
// src/spotify/routes.ts
// API routes for Spotify-related fan controls.
// ─────────────────────────────────────────────────────────────

import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { setTapInMode, getPollingStats } from './pollingService';
import { getCurrentlyPlaying } from './client';
import { db } from '../db';
import { logger } from '../middleware/logger';

export const spotifyRouter = Router();

// ─── Toggle Tap In Mode ───────────────────────────────────────
// POST /spotify/tap-in-mode
// Body: { enabled: boolean }
//
// When enabled=true: start polling this user's Spotify
// When enabled=false: stop polling, remove from artist dashboards

spotifyRouter.post('/tap-in-mode', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.user_id;
  const { enabled } = req.body;

  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: '"enabled" must be a boolean' });
  }

  try {
    await setTapInMode(userId, enabled);
    logger.info('Tap In Mode toggled', { user_id: userId, enabled });
    res.json({ success: true, tap_in_mode: enabled });
  } catch (err) {
    logger.error('Failed to toggle Tap In Mode', { user_id: userId, err });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── Get Current Listening Status ────────────────────────────
// GET /spotify/now-playing
// Returns what the authenticated user is currently listening to.
// Useful for the fan's own "Now Playing" UI.

spotifyRouter.get('/now-playing', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.user_id;

  try {
    const track = await getCurrentlyPlaying(userId);

    if (!track) {
      return res.json({ is_playing: false, track: null });
    }

    res.json({ is_playing: track.is_playing, track });
  } catch (err) {
    logger.error('Failed to get now playing', { user_id: userId, err });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── Get Fan's Superfan Stats ─────────────────────────────────
// GET /spotify/stats
// Returns the fan's stream counts across all artists.

spotifyRouter.get('/stats', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.user_id;

  try {
    const result = await db.query(
      `SELECT
         artist_spotify_id,
         artist_name,
         COUNT(*) as stream_count,
         MAX(listened_at) as last_listened
       FROM stream_records
       WHERE user_id = $1
       GROUP BY artist_spotify_id, artist_name
       ORDER BY stream_count DESC
       LIMIT 50`,
      [userId]
    );

    res.json({ artists: result.rows });
  } catch (err) {
    logger.error('Failed to get fan stats', { user_id: userId, err });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ─── Internal: Polling Stats (monitoring) ────────────────────
// GET /spotify/polling-stats
// Shows how many users are currently being polled.
// Lock this behind admin auth in production.

spotifyRouter.get('/polling-stats', (req: Request, res: Response) => {
  res.json(getPollingStats());
});
// ─── LiveKit Token ────────────────────────────────────────────
// POST /spotify/livekit-token
// Generates a LiveKit room token for a Tap In call

spotifyRouter.post('/livekit-token', requireAuth, async (req: Request, res: Response) => {
  const { room_name } = req.body;
  const userId = req.user!.user_id;

  try {
    const { AccessToken } = await import('livekit-server-sdk');
    
    const token = new AccessToken(
      process.env.LIVEKIT_API_KEY!,
      process.env.LIVEKIT_API_SECRET!,
      { identity: userId }
    );

    token.addGrant({
      roomJoin: true,
      room: room_name,
      canPublish: true,
      canSubscribe: true,
    });

    const jwt = await token.toJwt();
    res.json({ token: jwt, url: process.env.LIVEKIT_URL });
  } catch (err) {
    logger.error('Failed to generate LiveKit token', err);
    res.status(500).json({ error: 'Failed to generate token' });
  }
});
// ─── Save FCM Token ───────────────────────────────────────────
// POST /spotify/fcm-token
// Saves the fan's FCM push notification token

spotifyRouter.post('/fcm-token', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.user_id;
  const { fcm_token } = req.body;

  if (!fcm_token) return res.status(400).json({ error: 'fcm_token required' });

  try {
    await db.query('UPDATE users SET fcm_token = $1 WHERE id = $2', [fcm_token, userId]);
    logger.info('FCM token saved', { user_id: userId });
    res.json({ success: true });
  } catch (err) {
    logger.error('Failed to save FCM token', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});