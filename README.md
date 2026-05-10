# 1 Million Checkboxes — Scalable Real-Time System

A production-grade, real-time distributed web application where users toggle a massive grid of **1,000,000 checkboxes** and see updates propagate instantly across all connected clients.

---

## 📸 Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                          CLIENTS (Browser)                       │
│  ┌───────────────────────────────────────────────────────────┐  │
│  │  Canvas Renderer  │  WebSocket Client  │  Auth / JWT      │  │
│  └───────────────────────────────────────────────────────────┘  │
└─────────────────────────────────┬───────────────────────────────┘
                                  │ WebSocket /ws
                                  │ HTTP /api  /auth
┌─────────────────────────────────▼───────────────────────────────┐
│                         NODE.JS / EXPRESS                        │
│  ┌──────────────┐  ┌─────────────────┐  ┌──────────────────┐   │
│  │  Auth Routes │  │ Checkbox Routes  │  │  Status Routes   │   │
│  └──────────────┘  └─────────────────┘  └──────────────────┘   │
│  ┌──────────────────────────────────────────────────────────┐   │
│  │                   WebSocket Handler                       │   │
│  │  connection → auth verify → init state → message routing │   │
│  └──────────────────────────────────────────────────────────┘   │
│  ┌──────────────┐  ┌─────────────────┐                         │
│  │  Auth MW     │  │  Rate Limiter   │  ← Custom Sliding Window │
│  └──────────────┘  └─────────────────┘                         │
└─────────────────────────────────┬───────────────────────────────┘
                                  │ ioredis
┌─────────────────────────────────▼───────────────────────────────┐
│                            REDIS                                  │
│  ┌────────────────────────┐  ┌────────────────────────────────┐ │
│  │  checkboxes:bits       │  │  ratelimit:{id} (sorted sets)  │ │
│  │  BITFIELD — 1M bits    │  │  Sliding window rate limiting  │ │
│  │  ~122 KB memory        │  └────────────────────────────────┘ │
│  └────────────────────────┘  ┌────────────────────────────────┐ │
│  ┌────────────────────────┐  │  Pub/Sub Channel               │ │
│  │  checkboxes:stats      │  │  checkbox:updates              │ │
│  │  HASH — counters       │  │  (multi-instance broadcast)    │ │
│  └────────────────────────┘  └────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────┘
```

---

## 📁 Project Structure

```
million-checkboxes/
├── client/
│   ├── index.html          # Single-page application shell
│   ├── styles.css          # Industrial dark theme, full responsive
│   └── app.js              # Canvas renderer + WS client + auth
├── server/
│   ├── index.js            # Bootstrap: Redis → PubSub → HTTP → WS
│   ├── app.js              # Express config, middleware, routes
│   ├── routes/
│   │   ├── auth.js         # OAuth + demo login + JWT endpoints
│   │   ├── checkboxes.js   # REST: state, range, stats, single
│   │   └── status.js       # Health check endpoint
│   ├── sockets/
│   │   └── wsHandler.js    # WebSocket engine: connect/auth/toggle/broadcast
│   ├── services/
│   │   ├── redisService.js # Redis client, bitfield ops, Lua scripts
│   │   └── pubSubService.js# Pub/Sub subscriber + handler registry
│   ├── middleware/
│   │   ├── auth.js         # JWT verify/generate, WS token verify
│   │   └── rateLimiter.js  # Custom sliding window (HTTP + WS)
│   └── config/
│       └── passport.js     # Google OAuth 2.0 Passport strategy
├── .env.example
├── package.json
└── README.md
```

---

## 🔲 Redis Usage

### 1. Checkbox State — BitField (`checkboxes:bits`)
- Stores all 1,000,000 checkbox states as a **compact bit string**
- Uses Redis `GETBIT` / `SETBIT` for O(1) single access
- Uses a **Lua script** for atomic read-flip-write (prevents race conditions)
- Memory: ~122 KB for 1 million checkboxes (1 bit each)

```lua
-- Atomic toggle via Lua (no race condition possible)
local current = redis.call('GETBIT', key, idx)
local newval = 1 - current
redis.call('SETBIT', key, idx, newval)
```

### 2. Rate Limiting — Sorted Sets (`ratelimit:{identifier}`)
- Each identifier (user ID or IP) gets a sorted set
- Score = event timestamp (ms), Value = unique event UUID
- Sliding window: remove entries older than `windowMs`, count remainder
- Atomic via Lua script

### 3. Statistics — Hash (`checkboxes:stats`)
- `total_toggles`: global all-time toggle count
- `checked_count`: current number of checked boxes

### 4. Pub/Sub — Channel (`checkbox:updates`)
- When a checkbox is toggled, the update is **published** to this channel
- All server instances **subscribe** and relay to their connected WebSocket clients
- Enables horizontal scaling: add more Node.js instances, all clients stay in sync

---

## ⚡ WebSocket Flow

```
Client Connect
    │
    ├─→ Upgrade HTTP → WS at /ws?token=<jwt>
    │
    ├─→ Server: verify token, create client metadata
    │
    ├─→ Server → Client: { type: 'init', gridSize, user, connectedClients }
    │
    ├─→ Server → Client: [binary ArrayBuffer] — full checkbox state (~122KB)
    │
    │   [Client renders grid from binary buffer]
    │
    ├─→ Client → Server: { type: 'checkbox:toggle', index: 42000 }
    │
    ├─→ Server: rate limit check → Redis atomic toggle → publish to Pub/Sub
    │
    ├─→ Server → ALL Clients (via PubSub): { type: 'checkbox:update', index, value, userId }
    │
    └─→ Toggling Client ← { type: 'checkbox:ack', index, value, remaining }
```

**Event Types:**
| Direction | Type | Purpose |
|---|---|---|
| S→C | `init` | Grid metadata on connect |
| S→C | `[binary]` | Full checkbox state buffer |
| S→C | `checkbox:update` | A checkbox was toggled |
| C→S | `checkbox:toggle` | Toggle a checkbox |
| S→C | `checkbox:ack` | Confirmation + rate limit info |
| S→C | `meta:update` | Connected client count changed |
| C→S | `auth:refresh` | Provide new JWT after login |
| C→S | `ping` / S→C `pong` | Heartbeat / latency measurement |
| S→C | `error` | Auth, rate limit, or validation error |

---

## 🔒 Authentication Flow

### Demo Mode (default, `DEMO_MODE=true`)
1. User enters a display name in the UI
2. `POST /auth/demo/login` → creates a user object with random UUID
3. Server returns a **JWT** (24h expiry)
4. Token stored in `localStorage` + `httpOnly` cookie
5. WebSocket connections include `?token=<jwt>` in URL
6. Server verifies JWT on each WS connection and `checkbox:toggle` event

### Google OAuth 2.0 (production)
1. User clicks "Continue with Google"
2. `GET /auth/google` → redirects to Google consent screen
3. Google redirects to `GET /auth/google/callback`
4. Passport extracts profile, server generates JWT
5. JWT set as `httpOnly` cookie, user redirected to app
6. Same JWT flow as demo from here

### WebSocket Auth
- Token passed as URL query param: `ws://host/ws?token=eyJ...`
- Verified on connection using `verifyWsToken()`
- Unauthenticated sockets are read-only (can receive updates, cannot toggle)
- On login-after-connect: client sends `auth:refresh` with new token

---

## ⚖️ Rate Limiting Logic

**Algorithm: Sliding Window (custom, no libraries)**

```
Window: 1000ms (1 second)
Max events: 5 per window
Per: User ID (if authenticated) → IP (if anonymous)
```

**Implementation:**
```
On each event:
  1. ZREMRANGEBYSCORE key -inf (now - windowMs)   ← remove expired
  2. count = ZCARD key                             ← count recent
  3. if count >= max → reject with retryAfter
  4. ZADD key now uniqueId                         ← record event
  5. PEXPIRE key windowMs*2                        ← auto-cleanup
```

Applied to:
- **HTTP**: Express middleware on `POST /api/*` routes
- **WebSocket**: Checked on every `checkbox:toggle` event before Redis write
- Both use the **same Redis-backed implementation** for consistency across instances

---

## 🖥️ Frontend Architecture

- **Canvas API** (not DOM elements) — renders up to 1M cells efficiently
- **Viewport culling** — only renders the visible region during scroll
- **Dirty batching** — `requestAnimationFrame` coalesces rapid updates
- **Binary state** — receives ~122KB ArrayBuffer on connect (not JSON array)
- **Bit manipulation** — `Uint8Array` with manual bit get/set (1 bit per box)
- **Reconnect** — exponential backoff (1s → 2s → 4s … max 30s)

---

## 🚀 Setup Instructions

### Prerequisites
- Node.js ≥ 18
- Redis (local or remote)

### Option A: Local Redis

```bash
# macOS
brew install redis && brew services start redis

# Ubuntu/Debian
sudo apt install redis-server && sudo systemctl start redis

# Docker
docker run -d -p 6379:6379 redis:7-alpine
```

### Installation

```bash
# Clone / extract the project
cd million-checkboxes

# Install dependencies
npm install

# Configure environment
cp .env.example .env
# Edit .env — at minimum, DEMO_MODE=true works out of the box

# Start the server
npm start

# Development mode (auto-restart)
npm run dev
```

Open **http://localhost:3000**

### Test Multi-Client Real-Time Sync
1. Open two browser windows to `http://localhost:3000`
2. Sign in with different names in each
3. Toggle checkboxes — see instant sync across both windows

---

## 🌐 Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Server port |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL |
| `JWT_SECRET` | *(required)* | JWT signing key |
| `JWT_EXPIRY` | `24h` | JWT token lifetime |
| `OAUTH_CLIENT_ID` | — | Google OAuth client ID |
| `OAUTH_CLIENT_SECRET` | — | Google OAuth client secret |
| `CALLBACK_URL` | `http://localhost:3000/auth/google/callback` | OAuth redirect URL |
| `SESSION_SECRET` | *(required)* | Express session key |
| `GRID_SIZE` | `1000` | Grid width/height (total = N²) |
| `RATE_LIMIT_WINDOW_MS` | `1000` | Rate limit window (ms) |
| `RATE_LIMIT_MAX_EVENTS` | `5` | Max events per window |
| `DEMO_MODE` | `true` | Skip real OAuth, use demo login |

---

## 📊 Scalability Notes

- **Horizontal scaling**: Add more Node.js instances behind a load balancer (nginx, etc.)
- All instances share state via Redis; Pub/Sub propagates updates to all instances' WS clients
- Redis Cluster supported via `REDIS_URL` configuration
- Binary state transfer (~122KB) is efficient even at scale
- Canvas rendering handles millions of cells without DOM overhead

---

## 🛡️ Production Checklist

- [ ] Set strong `JWT_SECRET` and `SESSION_SECRET`
- [ ] Use Redis with persistence (AOF or RDB) for state durability
- [ ] Add TLS (HTTPS/WSS) — required for secure cookies
- [ ] Configure `CORS` origin to your domain
- [ ] Set up real Google OAuth credentials and update `CALLBACK_URL`
- [ ] Add process manager (PM2, systemd) for server resilience
- [ ] Monitor Redis memory (1M bits ≈ 122KB; rate limit keys are auto-expired)
#   1 - M i l l i o n - C h e c k b o x e s  
 