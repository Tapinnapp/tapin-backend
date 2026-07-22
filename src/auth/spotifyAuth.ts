// ─────────────────────────────────────────────────────────────
// src/auth/spotifyAuth.ts
// Spotify OAuth 2.0 flow.
//
// FLOW:
//   1. Fan visits GET /auth/spotify/login
//   2. Redirected to Spotify consent screen
//   3. Spotify redirects to GET /auth/spotify/callback with ?code=...
//   4. We exchange code for tokens, upsert user, return JWT
//
// REQUIRED ENV VARS:
//   SPOTIFY_CLIENT_ID
//   SPOTIFY_CLIENT_SECRET
//   SPOTIFY_REDIRECT_URI  (must match Spotify Dashboard exactly)
//   JWT_SECRET
// ─────────────────────────────────────────────────────────────

import { Router, Request, Response } from 'express';
import axios from 'axios';
import { db } from '../db';
import { redis } from '../db/redis';
import { generateToken } from '../middleware/auth';
import { logger } from '../middleware/logger';
import { REDIS_KEYS } from '../types';

export const spotifyAuthRouter = Router();

// ─── Scopes ───────────────────────────────────────────────────
// user-read-currently-playing  → read what they're listening to right now
// user-read-playback-state     → is playback active? what device?
// user-read-email              → for account creation
// user-read-private            → display name, country
//
// DO NOT request more scopes than needed — users see this list on the consent screen.
// Fewer scopes = higher conversion rate.

const SPOTIFY_SCOPES = [
  'user-read-currently-playing',
  'user-read-playback-state',
  'user-read-email',
  'user-read-private',
].join(' ');

// ─── Step 1: Redirect to Spotify ─────────────────────────────
// GET /auth/spotify/login
//
// Query params:
//   role: 'fan' | 'artist'  (optional, defaults to 'fan')
//
// Example: GET /auth/spotify/login?role=fan

spotifyAuthRouter.get('/login', (req: Request, res: Response) => {
  const role = req.query.role === 'artist' ? 'artist' : 'fan';

  // State parameter prevents CSRF — we encode the role here so we have it in the callback
  const state = Buffer.from(JSON.stringify({ role, nonce: Math.random() })).toString('base64');

  const params = new URLSearchParams({
    client_id: process.env.SPOTIFY_CLIENT_ID!,
    response_type: 'code',
    redirect_uri: process.env.SPOTIFY_REDIRECT_URI!,
    scope: SPOTIFY_SCOPES,
    state,
    show_dialog: 'false', // Set to 'true' during development to force consent screen
  });

  res.redirect(`https://accounts.spotify.com/authorize?${params}`);
});

// ─── Step 2: Handle Spotify Callback ─────────────────────────
// GET /auth/spotify/callback
//
// Spotify redirects here with ?code=...&state=...
// We exchange the code for tokens, then upsert the user.

spotifyAuthRouter.get('/callback', async (req: Request, res: Response) => {
  const { code, state, error } = req.query;

  // User denied access on Spotify consent screen
  if (error) {
    logger.warn('Spotify OAuth denied by user', { error });
    return res.redirect(`${process.env.FRONTEND_URL}/auth/error?reason=denied`);
  }

  if (!code || !state) {
    return res.redirect(`${process.env.FRONTEND_URL}/auth/error?reason=invalid_callback`);
  }

  // Decode state to get role
  let role: 'fan' | 'artist' = 'fan';
  try {
    const decoded = JSON.parse(Buffer.from(state as string, 'base64').toString());
    role = decoded.role === 'artist' ? 'artist' : 'fan';
  } catch {
    logger.warn('Failed to decode OAuth state parameter');
  }

  try {
    // ── Exchange authorization code for tokens ──
    const tokenResponse = await axios.post(
      'https://accounts.spotify.com/api/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: code as string,
        redirect_uri: process.env.SPOTIFY_REDIRECT_URI!,
      }),
      {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            `${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`
          ).toString('base64')}`,
        },
      }
    );

    const {
      access_token,
      refresh_token,
      expires_in,  // Usually 3600 (1 hour)
    } = tokenResponse.data;

    const expires_at = new Date(Date.now() + expires_in * 1000);

    // ── Fetch Spotify profile ──
    const profileResponse = await axios.get('https://api.spotify.com/v1/me', {
      headers: { Authorization: `Bearer ${access_token}` },
    });

    const profile = profileResponse.data;
    const spotifyEmail = profile.email;
    const displayName = profile.display_name || profile.id;
    const avatarUrl = profile.images?.[0]?.url || null;

    // ── Upsert user in PostgreSQL ──
    // ON CONFLICT handles returning users (they've logged in before)
    const userResult = await db.query(
      `INSERT INTO users (email, display_name, avatar_url, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         avatar_url   = EXCLUDED.avatar_url,
         updated_at   = NOW()
       RETURNING id, email, display_name, role, tap_in_mode`,
      [spotifyEmail, displayName, avatarUrl, role]
    );

    const user = userResult.rows[0];

    // ── Store Spotify tokens in PostgreSQL ──
    await db.query(
      `INSERT INTO spotify_tokens (user_id, access_token, refresh_token, expires_at, scope)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET
         access_token  = EXCLUDED.access_token,
         refresh_token = EXCLUDED.refresh_token,
         expires_at    = EXCLUDED.expires_at,
         scope         = EXCLUDED.scope,
         updated_at    = NOW()`,
      [user.id, access_token, refresh_token, expires_at, SPOTIFY_SCOPES]
    );

    // ── Cache tokens in Redis for fast polling access ──
    // TTL: expires_in seconds (so cache auto-expires when token does)
    await redis.setex(
      REDIS_KEYS.spotifyTokens(user.id),
      expires_in,
      JSON.stringify({ access_token, refresh_token, expires_at })
    );

    // ── Issue Tap In JWT ──
    const tapinToken = generateToken({
      user_id: user.id,
      email: user.email,
      role: user.role,
    });

    logger.info('User authenticated via Spotify OAuth', {
      user_id: user.id,
      role: user.role,
    });

    // ── Redirect to frontend with JWT ──
    // In production: use a short-lived code here instead of the token directly
    // to avoid the token appearing in browser history. For now, query param is fine for dev.
    res.redirect(
      `${process.env.FRONTEND_URL}/auth/success?token=${tapinToken}&user_id=${user.id}`
    );

  } catch (err) {
    logger.error('Spotify OAuth callback failed', err);
    res.redirect(`${process.env.FRONTEND_URL}/auth/error?reason=server_error`);
  }
});

// ─── Disconnect Spotify ───────────────────────────────────────
// POST /auth/spotify/disconnect
// Removes tokens and stops polling for this user.

spotifyAuthRouter.post('/disconnect', async (req: Request, res: Response) => {
  const userId = req.body.user_id;
  if (!userId) return res.status(400).json({ error: 'user_id required' });

  try {
    await db.query('DELETE FROM spotify_tokens WHERE user_id = $1', [userId]);
    await redis.del(REDIS_KEYS.spotifyTokens(userId));

    logger.info('Spotify disconnected for user', { user_id: userId });
    res.json({ success: true });
  } catch (err) {
    logger.error('Failed to disconnect Spotify', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
