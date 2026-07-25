# CLAUDE.md — Tap In Backend

> This file is for AI assistants and technical co-founders onboarding to this repo.
> It captures architecture decisions, quirks, deployment details, and operational knowledge.

---

## What This Is

Tap In is a real-time music fan connection platform. The backend:
- Polls Spotify every 12 seconds per active fan to detect what they're listening to
- Broadcasts listener data via WebSocket to artist dashboards in real time
- Handles Spotify OAuth, LiveKit video call token generation, and Firebase push notifications
- Stores every stream as a data asset in PostgreSQL

---

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js v24 + TypeScript (via `tsx`) |
| Framework | Express |
| Real-time | Socket.io (WebSocket + polling fallback) |
| Database | PostgreSQL 15 |
| Cache / Presence | Redis (Upstash in production) |
| Video Calls | LiveKit |
| Push Notifications | Firebase Cloud Messaging (FCM) |
| Spotify Integration | Spotify Web API (OAuth 2.0) |
| Deployment | Render (Starter plan — WebSockets require paid tier) |

---

## Cloud Deployment

**Production URL:** `https://tapin-backend-mgjn.onrender.com`

**Render Service ID:** `srv-d9gebgupbkes73cj4dp0`

**Important:** The free Render tier does NOT support WebSockets. Must be on Starter ($7/month) or above. WebSocket failures on free tier return 500 or 503 during handshake.

**GitHub Repo:** `https://github.com/Tapinnapp/tapin-backend`

Auto-deploys on push to `main`.

---

## Local Development

```bash
# Install dependencies
npm install

# Start server (hot reload)
npm run dev

# Start artist dashboard (separate terminal)
lsof -ti:3001 | xargs kill -9 && npx serve dashboard -p 3001
```

Server runs on `http://localhost:3000`
Dashboard runs on `http://localhost:3001`

**Restart commands if things break:**
```bash
# Kill port 3000 and restart
lsof -ti:3000 | xargs kill -9 && npm run dev

# Restart PostgreSQL (if DB connection lost)
brew services restart postgresql@15

# Restart Redis
brew services restart redis
```

---

## Environment Variables

### Local (`.env`)
```
PORT=3000
NODE_ENV=development
SPOTIFY_CLIENT_ID=4f9b85bea25e4fc887fd723de15dab5e
SPOTIFY_CLIENT_SECRET=ba52d40b28f04123a5a65d7d78b9c937
SPOTIFY_REDIRECT_URI=http://127.0.0.1:3000/auth/spotify/callback
JWT_SECRET=tapin_dev_secret_change_in_production
JWT_EXPIRES_IN=7d
DATABASE_URL=postgresql://localhost:5432/tapin
REDIS_URL=redis://localhost:6379
SPOTIFY_POLL_INTERVAL_MS=12000
FRONTEND_URL=http://localhost:3001
LIVEKIT_URL=wss://tapin-3lovn0e6.livekit.cloud
LIVEKIT_API_KEY=APITfQhdAatkmBc
LIVEKIT_API_SECRET=fmyhDSQqVVoNWZH5JBGuLxqleOoNOaAej4yfXTQ1kKkB
FIREBASE_SERVICE_ACCOUNT_PATH=./config/firebase-service-account.json
```

### Production (Render)
Same as above plus:
```
FIREBASE_SERVICE_ACCOUNT_JSON=<full JSON string from firebase-service-account.json>
DATABASE_URL=<Render PostgreSQL internal URL>
REDIS_URL=rediss://<Upstash connection string>
SPOTIFY_REDIRECT_URI=https://tapin-backend-mgjn.onrender.com/auth/spotify/callback
FRONTEND_URL=https://tapin-backend-mgjn.onrender.com
```

**Critical:** `FIREBASE_SERVICE_ACCOUNT_JSON` must be the entire JSON contents of the Firebase service account key as a single-line string. The production server reads from this env var; local uses the file path.

---

## Database

### Local
```bash
createdb tapin
psql tapin  # connect
```

### Production (Render PostgreSQL)
- External URL: `postgresql://tapin_db_4ite_user:...@dpg-d9geed3rjlhs739jbdj0-a.oregon-postgres.render.com/tapin_db_4ite`
- Internal URL (only works from within Render): `postgresql://...@dpg-d9geed3rjlhs739jbdj0-a/tapin_db_4ite`

### Schema
Tables: `users`, `spotify_tokens`, `artist_spotify_profiles`, `stream_records`, `tapin_calls`

**Gotcha:** The `fcm_token` column on the `users` table was added manually after initial deploy. If you create a fresh database, the `initDB()` function handles this via `CREATE TABLE IF NOT EXISTS` — but it **does not** run `ALTER TABLE` for columns added after the fact. If you see `column "fcm_token" does not exist` errors, run:
```sql
ALTER TABLE users ADD COLUMN IF NOT EXISTS fcm_token TEXT;
```

---

## Spotify Integration

**Scopes requested:**
- `user-read-currently-playing`
- `user-read-playback-state`
- `user-read-email`
- `user-read-private`

**Polling:** Every 12 seconds per active fan (configurable via `SPOTIFY_POLL_INTERVAL_MS`). Polling only runs for users with `tap_in_mode = TRUE`.

**Token refresh:** Handled automatically in `src/spotify/client.ts`. Access tokens expire every hour. Refresh tokens don't expire unless user revokes access.

**Gotcha:** Spotify's `currently-playing` endpoint returns 204 (no body) when nothing is playing. The client handles this by returning `null`.

**Gotcha:** Spotify rate limits apply per OAuth token. At 1 poll per 12 seconds, each user uses ~5 requests/minute.

---

## WebSocket Architecture

**Event flow:**
1. Fan connects → `room:join` event with `spotify_artist_id`
2. Polling service fires → `listener:update` event to artist room
3. Artist clicks Tap In → `tapin:initiate` event
4. Server delivers → `tapin:incoming` event to fan's personal room (`fan:{userId}`)
5. Fan accepts → `tapin:accepted` event → LiveKit room opened

**Room naming:**
- Artist rooms: `artist:{spotifyArtistId}`
- Fan personal rooms: `fan:{userId}`

**Gotcha:** The dashboard joins an artist room based on the currently playing song's artist ID. If the song changes, `getNowPlaying()` detects the new artist and emits a new `room:join`. The old room subscription is NOT explicitly left — Socket.io handles this via the connection lifecycle.

**Gotcha:** Socket.io CORS must be set to `origin: '*'` for the dashboard served from `localhost:3001` to connect to the production server. The Express CORS middleware and the Socket.io CORS config are separate — both must allow `*`.

---

## LiveKit

**Project:** `tapin-3lovn0e6.livekit.cloud`

Token generation endpoint: `POST /spotify/livekit-token`
- Requires JWT auth
- Body: `{ room_name: string }`
- Returns: `{ token: string, url: string }`

Room names follow the pattern `tapin-{fanUserId}`.

---

## Firebase Push Notifications

**Project:** `tapin-defb9`
**VAPID Key:** `BJ6UaE28D8a_FW6KKofoj4YtX9tIH9tyEB3d939_Fh5zsVAJVC7UI7-5ILqKCJcagqC5_XMe_6ZehvkLJM_ef_k`

FCM tokens are stored in `users.fcm_token`. They are saved when a fan connects to the dashboard and Firebase initializes.

**Gotcha:** Firebase Admin SDK v12+ changed its export structure. Use `require('firebase-admin/app')` and `require('firebase-admin/messaging')` (subpath imports), NOT `import * as admin from 'firebase-admin'`.

---

## Project Structure

```
src/
├── index.ts                    # Entry point
├── types/index.ts              # Shared TypeScript types + Redis key patterns
├── db/
│   ├── index.ts                # PostgreSQL pool + schema + helper queries
│   └── redis.ts                # Redis client
├── middleware/
│   ├── auth.ts                 # JWT middleware
│   └── logger.ts               # Winston logger
├── auth/
│   └── spotifyAuth.ts          # Spotify OAuth login + callback
├── spotify/
│   ├── client.ts               # Spotify API calls + auto token refresh
│   ├── pollingService.ts       # Core: polls Spotify every 12s per fan
│   └── routes.ts               # Fan control endpoints + LiveKit token
├── realtime/
│   └── socketServer.ts         # WebSocket server
└── notifications/
    └── pushService.ts          # Firebase push notification sender

dashboard/                      # Artist dashboard (static HTML)
└── index.html                  # Single-file dashboard app
```

---

## Known Issues / Future Work

- **Audio fingerprinting:** Currently depends on Spotify API. Long-term, build a mic-based fingerprinting layer (like Shazam) to detect any audio regardless of platform.
- **Artist role:** Currently any user can connect as an artist. Need proper artist verification (link Spotify artist profile to user account).
- **Scaling:** Polling runs in the same process as the API. At 10k+ concurrent users, move to a separate worker process or queue-based architecture.
- **FCM on iOS:** Push notifications work in the browser but native iOS push requires APNs integration via Firebase. The current implementation uses web push only.
- **Token expiry:** JWT tokens expire in 7 days. Add a refresh token flow so users don't get logged out.

---

## Key People / Services

| Service | URL / Contact |
|---|---|
| Spotify Developer App | developer.spotify.com → TapIN app |
| LiveKit Dashboard | livekit.io → tapin-3lovn0e6 project |
| Firebase Console | console.firebase.google.com → tapin-defb9 |
| Render Dashboard | dashboard.render.com → tapin-backend service |
| Upstash Redis | upstash.com → tapin-redis |
| GitHub | github.com/Tapinnapp/tapin-backend |
