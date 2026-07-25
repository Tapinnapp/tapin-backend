# DEPLOYMENT.md — Tap In Backend Ops Guide

> "The app broke, now what?" — Start here.

---

## Where It Runs

| Thing | Location |
|---|---|
| Backend | Render — Starter plan ($7/mo) |
| Production URL | `https://tapin-backend-mgjn.onrender.com` |
| Render Dashboard | `dashboard.render.com/web/srv-d9gebgupbkes73cj4dp0` |
| Logs | `dashboard.render.com/web/srv-d9gebgupbkes73cj4dp0/logs` |
| Database | Render PostgreSQL — Oregon (US West) |
| Redis | Upstash — US-West-2 |
| GitHub | `github.com/Tapinnapp/tapin-backend` |
| Staging | None — dev runs locally on `localhost:3000` |

**Health check:** `https://tapin-backend-mgjn.onrender.com/health`
Returns `{"status":"ok","timestamp":"..."}` if alive.

---

## Environment Variables

### 🔴 Secrets — NEVER commit these
```
SPOTIFY_CLIENT_SECRET
JWT_SECRET
LIVEKIT_API_SECRET
FIREBASE_SERVICE_ACCOUNT_JSON
DATABASE_URL
REDIS_URL
```
Stored in: **Render Environment Variables** (dashboard → Environment tab)

### 🟢 Safe to commit (already in .env.example)
```
PORT
NODE_ENV
SPOTIFY_CLIENT_ID
SPOTIFY_REDIRECT_URI
SPOTIFY_POLL_INTERVAL_MS
LIVEKIT_URL
LIVEKIT_API_KEY
FRONTEND_URL
JWT_EXPIRES_IN
```

### Where secrets live
- **Production:** Render dashboard → Environment tab
- **Local dev:** `.env` file (gitignored)
- **Firebase key:** `config/firebase-service-account.json` (gitignored locally) + `FIREBASE_SERVICE_ACCOUNT_JSON` env var on Render
- **Backup:** Keep a copy of all secrets in a secure password manager (1Password, etc.)

---

## How to Deploy

### Normal deployment (push code)
```bash
git add .
git commit -m "your message"
git push origin main
```
Render auto-deploys on every push to `main`. Takes ~45–60 seconds.

### Manual deploy (force redeploy without code change)
1. Go to `dashboard.render.com/web/srv-d9gebgupbkes73cj4dp0`
2. Click **Manual Deploy → Deploy latest commit**

### Check if deploy succeeded
1. Go to Render logs
2. Look for: `Tap In server running on port 3000` + `Your service is live 🎉`
3. Hit the health check: `https://tapin-backend-mgjn.onrender.com/health`

### Deploy time
- Normal: ~45–60 seconds
- Cold start (after inactivity on free tier): up to 50 seconds extra delay on first request
- Starter plan: always warm, no cold starts

---

## Rollback Procedure

### If new deploy broke something
1. Go to `dashboard.render.com/web/srv-d9gebgupbkes73cj4dp0/deploys`
2. Find the last working deploy
3. Click **Rollback** next to it
4. Confirm — Render redeploys the old version in ~45 seconds

### If database got corrupted
- Render PostgreSQL has daily backups on paid plans
- Go to `dashboard.render.com/d/dpg-d9geed3rjlhs739jbdj0-a` → Backups tab
- Restore from most recent backup before the incident

### If you need to revert code locally
```bash
git log --oneline -10          # find the good commit hash
git revert HEAD                # undo last commit
git push origin main           # triggers redeploy
```

---

## Monitoring & Alerts

### Is the backend down?
1. Hit health check: `https://tapin-backend-mgjn.onrender.com/health`
   - ✅ Returns JSON → server is up
   - ❌ No response / error → server is down
2. Check Render dashboard for service status
3. Check Render logs for crash errors

### First things to check when artists report issues

| Symptom | First check |
|---|---|
| Dashboard not loading listeners | Is polling running? Check logs for `Poll complete` |
| Can't connect to dashboard | CORS error? Check Chrome console for red errors |
| Tap In not reaching fan phone | Check logs for `TAP_IN_INITIATE received` — if missing, socket emit failed |
| Spotify not detecting songs | Check logs for `Unexpected 401` — Spotify token expired, re-auth |
| Video call not opening | LiveKit token endpoint — check `POST /spotify/livekit-token` returns 200 |
| Fan app not connecting | FCM token column missing? Run: `ALTER TABLE users ADD COLUMN IF NOT EXISTS fcm_token TEXT;` |

### Search Render logs for errors
Go to logs page and search for:
- `error` — any server errors
- `ECONNREFUSED` — Redis or DB connection lost
- `401` — Spotify token expired
- `fcm_token` — database column issue (has happened before)

### If Redis goes down
- Listener presence data will be lost (fans disappear from dashboards)
- Polling continues but no WebSocket broadcasts
- Fix: Restart Redis on Upstash dashboard or wait for auto-recovery

### If PostgreSQL goes down
- Server will fail to start (`Database schema initialised` won't appear in logs)
- Fix: Check Render PostgreSQL dashboard for outage status
- Restart server after DB recovers: Manual deploy on Render

---

## External Service Dashboards

| Service | Dashboard | What to check |
|---|---|---|
| Render | dashboard.render.com | Server status, logs, deploys |
| Upstash Redis | console.upstash.com | Connection count, memory usage |
| Render PostgreSQL | dashboard.render.com/d/dpg-d9geed3rjlhs739jbdj0-a | DB status, backups |
| Spotify Developer | developer.spotify.com/dashboard | API quota, app status |
| LiveKit | cloud.livekit.io | Room activity, usage |
| Firebase | console.firebase.google.com | FCM delivery stats |

---

## Database — Quick Reference

### Connect to production DB from local machine
```bash
psql "postgresql://tapin_db_4ite_user:ZfKNKUlo64OJHh89NvpZSYc0M4qNUEjD@dpg-d9geed3rjlhs739jbdj0-a.oregon-postgres.render.com/tapin_db_4ite"
```

### Useful queries
```sql
-- Check active users
SELECT id, email, display_name, tap_in_mode FROM users;

-- Check stream count
SELECT COUNT(*) FROM stream_records;

-- Check recent Tap In calls
SELECT * FROM tapin_calls ORDER BY initiated_at DESC LIMIT 10;

-- Fix missing fcm_token column (has happened before)
ALTER TABLE users ADD COLUMN IF NOT EXISTS fcm_token TEXT;
```
