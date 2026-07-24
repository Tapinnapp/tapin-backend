import { Pool } from 'pg';
import { logger } from '../middleware/logger';

export const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

db.on('error', (err) => {
  logger.error('Unexpected PostgreSQL pool error', err);
});

export async function initDB(): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        email           TEXT UNIQUE NOT NULL,
        display_name    TEXT NOT NULL,
        avatar_url      TEXT,
        role            TEXT NOT NULL CHECK (role IN ('fan', 'artist')),
        tap_in_mode     BOOLEAN NOT NULL DEFAULT FALSE,
        fcm_token       TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS spotify_tokens (
        user_id         UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        access_token    TEXT NOT NULL,
        refresh_token   TEXT NOT NULL,
        expires_at      TIMESTAMPTZ NOT NULL,
        scope           TEXT NOT NULL,
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS artist_spotify_profiles (
        user_id             UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        spotify_artist_id   TEXT NOT NULL UNIQUE,
        spotify_artist_name TEXT NOT NULL,
        followers           INTEGER DEFAULT 0,
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS stream_records (
        id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        artist_spotify_id   TEXT NOT NULL,
        spotify_track_id    TEXT NOT NULL,
        track_name          TEXT NOT NULL,
        artist_name         TEXT NOT NULL,
        listened_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        duration_ms         INTEGER NOT NULL
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_streams_user_artist ON stream_records(user_id, artist_spotify_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_streams_artist_recent ON stream_records(artist_spotify_id, listened_at DESC)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS tapin_calls (
        id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        artist_user_id  UUID NOT NULL REFERENCES users(id),
        fan_user_id     UUID NOT NULL REFERENCES users(id),
        track_name      TEXT NOT NULL,
        initiated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        accepted_at     TIMESTAMPTZ,
        ended_at        TIMESTAMPTZ,
        duration_ms     INTEGER,
        clip_s3_url     TEXT,
        status          TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'declined', 'missed', 'completed'))
      )
    `);
    await client.query('COMMIT');
    logger.info('Database schema initialised successfully');
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('Failed to initialise database schema', err);
    throw err;
  } finally {
    client.release();
  }
}

export async function getSuperfanScore(userId: string, artistSpotifyId: string): Promise<number> {
  const result = await db.query(
    `SELECT COUNT(*) as count FROM stream_records WHERE user_id = $1 AND artist_spotify_id = $2`,
    [userId, artistSpotifyId]
  );
  return parseInt(result.rows[0].count, 10);
}

export async function recordStream(
  userId: string, artistSpotifyId: string, trackId: string,
  trackName: string, artistName: string, durationMs: number
): Promise<void> {
  await db.query(
    `INSERT INTO stream_records (user_id, artist_spotify_id, spotify_track_id, track_name, artist_name, duration_ms) VALUES ($1, $2, $3, $4, $5, $6)`,
    [userId, artistSpotifyId, trackId, trackName, artistName, durationMs]
  );
}

export async function getTopFans(artistSpotifyId: string, limit: number = 50) {
  const result = await db.query(
    `SELECT u.id as user_id, u.display_name, COUNT(s.id) as stream_count
     FROM stream_records s JOIN users u ON u.id = s.user_id
     WHERE s.artist_spotify_id = $1
     GROUP BY u.id, u.display_name ORDER BY stream_count DESC LIMIT $2`,
    [artistSpotifyId, limit]
  );
  return result.rows;
}