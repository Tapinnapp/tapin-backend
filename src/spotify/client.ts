// ─────────────────────────────────────────────────────────────
// src/spotify/client.ts
// Spotify API client with automatic token refresh.
//
// Spotify access tokens expire after 1 hour. This module
// handles refreshing transparently so the polling service
// never fails due to an expired token.
// ─────────────────────────────────────────────────────────────

import axios, { AxiosError } from 'axios';
import { db } from '../db';
import { redis } from '../db/redis';
import { logger } from '../middleware/logger';
import { SpotifyTokens, SpotifyTrack, REDIS_KEYS } from '../types';

// ─── Get Valid Tokens ─────────────────────────────────────────
// Returns valid tokens for a user, refreshing if expired.
// Checks Redis cache first (fast), falls back to PostgreSQL.

export async function getValidSpotifyTokens(userId: string): Promise<SpotifyTokens | null> {
  // 1. Try Redis cache first
  const cached = await redis.get(REDIS_KEYS.spotifyTokens(userId));
  if (cached) {
    const tokens: SpotifyTokens = JSON.parse(cached);
    // Check if access token is still valid (with 60s buffer)
    if (new Date(tokens.expires_at).getTime() > Date.now() + 60_000) {
      return tokens;
    }
    // Cached token is expired — fall through to refresh
  }

  // 2. Load from PostgreSQL
  const result = await db.query(
    'SELECT * FROM spotify_tokens WHERE user_id = $1',
    [userId]
  );

  if (result.rows.length === 0) {
    return null; // User hasn't connected Spotify
  }

  const tokens: SpotifyTokens = result.rows[0];

  // 3. Check if access token is still valid
  if (new Date(tokens.expires_at).getTime() > Date.now() + 60_000) {
    // Still valid — update Redis cache
    const ttl = Math.floor((new Date(tokens.expires_at).getTime() - Date.now()) / 1000);
    await redis.setex(REDIS_KEYS.spotifyTokens(userId), ttl, JSON.stringify(tokens));
    return tokens;
  }

  // 4. Token expired — refresh it
  return await refreshSpotifyToken(userId, tokens.refresh_token);
}

// ─── Refresh Token ────────────────────────────────────────────
// Called when access_token is expired. Uses refresh_token to get new one.
// Refresh tokens don't expire (unless user revokes access).

async function refreshSpotifyToken(
  userId: string,
  refreshToken: string
): Promise<SpotifyTokens | null> {
  try {
    const response = await axios.post(
      'https://accounts.spotify.com/api/token',
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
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

    const { access_token, expires_in, refresh_token: new_refresh_token } = response.data;
    const expires_at = new Date(Date.now() + expires_in * 1000);

    // Spotify sometimes issues a new refresh token — use it if provided
    const finalRefreshToken = new_refresh_token || refreshToken;

    const updatedTokens: SpotifyTokens = {
      access_token,
      refresh_token: finalRefreshToken,
      expires_at,
      scope: response.data.scope,
    };

    // Persist to PostgreSQL
    await db.query(
      `UPDATE spotify_tokens SET
         access_token  = $1,
         refresh_token = $2,
         expires_at    = $3,
         updated_at    = NOW()
       WHERE user_id = $4`,
      [access_token, finalRefreshToken, expires_at, userId]
    );

    // Update Redis cache
    await redis.setex(
      REDIS_KEYS.spotifyTokens(userId),
      expires_in,
      JSON.stringify(updatedTokens)
    );

    logger.debug('Spotify token refreshed', { user_id: userId });
    return updatedTokens;

  } catch (err) {
    const axiosErr = err as AxiosError;
    if (axiosErr.response?.status === 400) {
      // Refresh token is invalid or revoked (user disconnected from Spotify settings)
      logger.warn('Spotify refresh token invalid — removing tokens', { user_id: userId });
      await db.query('DELETE FROM spotify_tokens WHERE user_id = $1', [userId]);
      await redis.del(REDIS_KEYS.spotifyTokens(userId));
      return null;
    }
    logger.error('Failed to refresh Spotify token', { user_id: userId, err });
    return null;
  }
}

// ─── Get Currently Playing ────────────────────────────────────
// The core API call. Returns what the user is listening to RIGHT NOW.
// Returns null if nothing is playing or user has no active session.
//
// Spotify API docs:
// GET https://api.spotify.com/v1/me/player/currently-playing
// Response codes:
//   200 → something is playing, body contains track data
//   204 → authenticated but nothing is playing
//   401 → token expired (handled above)
//   429 → rate limited (we back off)

export async function getCurrentlyPlaying(userId: string): Promise<SpotifyTrack | null> {
  const tokens = await getValidSpotifyTokens(userId);
  if (!tokens) return null;

  try {
    const response = await axios.get(
      'https://api.spotify.com/v1/me/player/currently-playing',
      {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
        params: { additional_types: 'track' }, // Exclude podcasts/episodes
      }
    );

    // 204 = authenticated but nothing playing
    if (response.status === 204 || !response.data) {
      return null;
    }

    const data = response.data;

    // Only track audio (skip podcasts)
    if (data.currently_playing_type !== 'track') {
      return null;
    }

    // Map Spotify response to our clean SpotifyTrack type
    const track: SpotifyTrack = {
      spotify_track_id: data.item.id,
      track_name: data.item.name,
      artist_name: data.item.artists.map((a: any) => a.name).join(', '),
      artist_id: data.item.artists[0]?.id || '',  // Primary artist
      album_name: data.item.album.name,
      album_art_url: data.item.album.images[0]?.url || '',
      duration_ms: data.item.duration_ms,
      progress_ms: data.progress_ms,
      is_playing: data.is_playing,
    };

    return track;

  } catch (err) {
    const axiosErr = err as AxiosError;

    if (axiosErr.response?.status === 429) {
      // Rate limited — log and return null (polling will retry next cycle)
      const retryAfter = axiosErr.response.headers['retry-after'] || 10;
      logger.warn('Spotify rate limit hit', { user_id: userId, retry_after: retryAfter });
      return null;
    }

    if (axiosErr.response?.status === 401) {
      // Token expired despite our refresh logic — clear cache and try once more
      await redis.del(REDIS_KEYS.spotifyTokens(userId));
      logger.warn('Unexpected 401 from Spotify', { user_id: userId });
      return null;
    }

    logger.error('Spotify currently-playing request failed', { user_id: userId });
    return null;
  }
}
