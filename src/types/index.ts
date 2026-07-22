// ─────────────────────────────────────────────────────────────
// src/types/index.ts
// Shared TypeScript types used across the entire Tap In backend.
// ─────────────────────────────────────────────────────────────

// ─── User ────────────────────────────────────────────────────

export interface User {
  id: string;
  email: string;
  display_name: string;
  avatar_url?: string;
  role: 'fan' | 'artist';
  tap_in_mode: boolean;       // Is this fan available to receive a Tap In call?
  created_at: Date;
  updated_at: Date;
}

// ─── Spotify OAuth Tokens ─────────────────────────────────────

export interface SpotifyTokens {
  access_token: string;
  refresh_token: string;
  expires_at: Date;           // When access_token expires (access tokens last 1 hour)
  scope: string;              // Space-separated list of granted scopes
}

export interface SpotifyTokenRecord extends SpotifyTokens {
  user_id: string;
}

// ─── Currently Playing ────────────────────────────────────────
// What Spotify tells us when we poll the currently-playing endpoint

export interface SpotifyTrack {
  spotify_track_id: string;
  track_name: string;
  artist_name: string;
  artist_id: string;          // Spotify artist ID — used to match with artist accounts
  album_name: string;
  album_art_url: string;
  duration_ms: number;
  progress_ms: number;        // How far into the track they are
  is_playing: boolean;
}

// ─── Listener Event ───────────────────────────────────────────
// What gets broadcast to the artist dashboard when a fan is listening

export interface ListenerEvent {
  user_id: string;
  display_name: string;
  avatar_url?: string;
  location_city?: string;     // Optional — only if user granted location permission
  location_country?: string;
  track: SpotifyTrack;
  tap_in_mode: boolean;       // Whether this fan is available for a call right now
  total_streams: number;      // All-time stream count for this artist (superfan score)
  listening_since: Date;      // When they started this session
  timestamp: Date;
}

// ─── Stream Record ────────────────────────────────────────────
// Persisted to PostgreSQL every time we detect a new song play

export interface StreamRecord {
  id: string;
  user_id: string;
  artist_id: string;
  spotify_track_id: string;
  track_name: string;
  artist_name: string;
  listened_at: Date;
  duration_ms: number;
}

// ─── Artist Dashboard State ───────────────────────────────────
// What the artist sees — a snapshot of who is listening right now

export interface ArtistDashboardState {
  artist_id: string;
  active_listeners: ListenerEvent[];
  tap_in_mode_listeners: ListenerEvent[];   // Filtered: only fans available for calls
  total_active: number;
  last_updated: Date;
}

// ─── JWT Payload ──────────────────────────────────────────────

export interface JWTPayload {
  user_id: string;
  email: string;
  role: 'fan' | 'artist';
  iat?: number;
  exp?: number;
}

// ─── Redis Key Patterns ───────────────────────────────────────
// Centralised so key names never drift between files

export const REDIS_KEYS = {
  // Active listener entry for a specific fan
  // TTL: 30s (refreshed every poll cycle)
  activeListener: (userId: string) => `listener:active:${userId}`,

  // Set of all currently-active listener user_ids for an artist
  artistListeners: (artistSpotifyId: string) => `artist:listeners:${artistSpotifyId}`,

  // Spotify tokens for a user (cached to avoid DB round-trips)
  spotifyTokens: (userId: string) => `spotify:tokens:${userId}`,

  // Rate limit key — how many times we've polled for a user this minute
  pollRateLimit: (userId: string) => `poll:ratelimit:${userId}`,
} as const;

// ─── Socket.io Event Names ────────────────────────────────────

export const SOCKET_EVENTS = {
  // Server → Artist: a fan just started/updated listening
  LISTENER_UPDATE: 'listener:update',

  // Server → Artist: a fan stopped listening (poll returned nothing)
  LISTENER_LEFT: 'listener:left',

  // Server → Fan: an artist wants to Tap In with you
  TAP_IN_INCOMING: 'tapin:incoming',

  // Fan → Server: fan accepted the call
  TAP_IN_ACCEPTED: 'tapin:accepted',

  // Fan → Server: fan declined the call
  TAP_IN_DECLINED: 'tapin:declined',

  // Artist → Server: initiate a Tap In with a specific fan
  TAP_IN_INITIATE: 'tapin:initiate',

  // Both directions: join the artist's real-time room
  JOIN_ARTIST_ROOM: 'room:join',
} as const;
