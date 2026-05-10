const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');
const { verifyWsToken } = require('../middleware/auth');
const { wsRateLimiter, buildWsIdentifier, RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_EVENTS } = require('../middleware/rateLimiter');
const {
  toggleCheckbox,
  getAllCheckboxes,
  publishUpdate,
  TOTAL_BOXES,
  GRID_SIZE,
} = require('../services/redisService');
const { onMessage } = require('../services/pubSubService');

// Connected clients map: socketId → { ws, user, ip, socketId }
const clients = new Map();

// Stats
let totalConnections = 0;
let totalMessages = 0;

/**
 * Initialize the WebSocket server attached to the HTTP server.
 */
function initWebSocket(server) {
  const wss = new WebSocket.Server({
    server,
    path: '/ws',
    // Custom HTTP upgrade handler for auth
    handleProtocols: (protocols) => {
      return protocols.size ? protocols.values().next().value : false;
    },
  });

  // Register Redis Pub/Sub handler — broadcast incoming updates to all WS clients
  onMessage((payload) => {
    broadcastToAll({
      type: 'checkbox:update',
      ...payload,
    });
  });

  wss.on('connection', (ws, req) => {
    handleConnection(ws, req);
  });

  wss.on('error', (err) => {
    console.error('[WSS] Server error:', err.message);
  });

  // Heartbeat: ping clients every 30s to detect stale connections
  const heartbeatInterval = setInterval(() => {
    for (const [socketId, client] of clients.entries()) {
      if (!client.alive) {
        console.log(`[WS] Client ${socketId} timed out, terminating`);
        client.ws.terminate();
        clients.delete(socketId);
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        clients.delete(socketId);
      }
    }
  }, 30000);

  wss.on('close', () => clearInterval(heartbeatInterval));

  console.log(`[WS] Server attached to HTTP (path: /ws)`);
  return wss;
}

/**
 * Handle a new WebSocket connection.
 */
async function handleConnection(ws, req) {
  const socketId = uuidv4();
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim()
    || req.socket?.remoteAddress
    || 'unknown';

  // Extract token from URL query or header
  const url = new URL(req.url, `http://localhost`);
  const token = url.searchParams.get('token') || req.headers['authorization']?.replace('Bearer ', '');
  const user = verifyWsToken(token);

  const clientMeta = {
    ws,
    socketId,
    ip,
    user,
    alive: true,
    connectedAt: Date.now(),
  };

  clients.set(socketId, clientMeta);
  totalConnections++;

  console.log(`[WS] Client connected: ${socketId} | User: ${user?.displayName || 'anonymous'} | IP: ${ip} | Total: ${clients.size}`);

  // Send initial state
  await sendInitialState(ws, socketId, user);

  // Broadcast updated connection count
  broadcastMeta();

  // Pong handler (heartbeat response)
  ws.on('pong', () => {
    if (clients.has(socketId)) {
      clients.get(socketId).alive = true;
    }
  });

  // Message handler
  ws.on('message', (data) => {
    handleMessage(ws, socketId, clientMeta, data);
  });

  // Disconnect handler
  ws.on('close', () => {
    clients.delete(socketId);
    console.log(`[WS] Client disconnected: ${socketId} | Remaining: ${clients.size}`);
    broadcastMeta();
  });

  ws.on('error', (err) => {
    console.error(`[WS] Error on ${socketId}:`, err.message);
    clients.delete(socketId);
  });
}

/**
 * Send initial checkbox state to a newly connected client.
 * Uses binary buffer for efficiency.
 */
async function sendInitialState(ws, socketId, user) {
  try {
    const buf = await getAllCheckboxes();

    // Send binary state first
    send(ws, {
      type: 'init',
      gridSize: GRID_SIZE,
      totalBoxes: TOTAL_BOXES,
      connectedClients: clients.size,
      user: user ? { id: user.id, displayName: user.displayName } : null,
    });

    // Send binary buffer as raw binary WebSocket frame
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(buf, { binary: true });
    }
  } catch (err) {
    console.error(`[WS] Failed to send initial state to ${socketId}:`, err.message);
  }
}

/**
 * Handle incoming WebSocket messages from a client.
 */
async function handleMessage(ws, socketId, clientMeta, rawData) {
  totalMessages++;

  let msg;
  try {
    msg = JSON.parse(rawData.toString());
  } catch {
    send(ws, { type: 'error', message: 'Invalid JSON' });
    return;
  }

  const { type } = msg;

  switch (type) {
    case 'checkbox:toggle':
      await handleToggle(ws, socketId, clientMeta, msg);
      break;

    case 'ping':
      send(ws, { type: 'pong', ts: Date.now() });
      break;

    case 'auth:refresh':
      // Client is providing a new token (e.g. after login)
      if (msg.token) {
        const user = verifyWsToken(msg.token);
        if (user) {
          clientMeta.user = user;
          clients.get(socketId).user = user;
          send(ws, { type: 'auth:ok', user: { id: user.id, displayName: user.displayName } });
        } else {
          send(ws, { type: 'auth:error', message: 'Invalid token' });
        }
      }
      break;

    default:
      send(ws, { type: 'error', message: `Unknown event type: ${type}` });
  }
}

/**
 * Handle a checkbox toggle event.
 */
async function handleToggle(ws, socketId, clientMeta, msg) {
  const { user, ip } = clientMeta;

  // Authentication check — only authenticated users can toggle
  if (!user) {
    send(ws, {
      type: 'error',
      code: 'AUTH_REQUIRED',
      message: 'You must be logged in to toggle checkboxes',
    });
    return;
  }

  const { index } = msg;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= TOTAL_BOXES) {
    send(ws, { type: 'error', message: `Invalid checkbox index: ${index}` });
    return;
  }

  // Rate limiting — check per user/IP
  const identifier = buildWsIdentifier({ userId: user.id, socketId, ip });
  const rateResult = await wsRateLimiter(identifier, RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_EVENTS);

  if (!rateResult.allowed) {
    send(ws, {
      type: 'error',
      code: 'RATE_LIMITED',
      message: `Slow down! Rate limit: ${RATE_LIMIT_MAX_EVENTS} toggles per ${RATE_LIMIT_WINDOW_MS}ms`,
      retryAfter: rateResult.retryAfter,
      remaining: rateResult.remaining,
    });
    return;
  }

  try {
    // Atomically toggle in Redis and get new value
    const newValue = await toggleCheckbox(index);

    // Publish to Redis Pub/Sub — other server instances will relay to their WS clients
    await publishUpdate({
      index,
      value: newValue,
      userId: user.id,
      displayName: user.displayName,
      ts: Date.now(),
    });

    // Send confirmation to the toggling client
    send(ws, {
      type: 'checkbox:ack',
      index,
      value: newValue,
      remaining: rateResult.remaining,
    });

  } catch (err) {
    console.error(`[WS] Toggle error on index ${index}:`, err.message);
    send(ws, { type: 'error', message: 'Failed to toggle checkbox' });
  }
}

/**
 * Broadcast a message to ALL connected clients.
 */
function broadcastToAll(payload, excludeSocketId = null) {
  const data = JSON.stringify(payload);
  for (const [socketId, client] of clients.entries()) {
    if (socketId === excludeSocketId) continue;
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}

/**
 * Broadcast metadata (client count) to all clients.
 */
function broadcastMeta() {
  broadcastToAll({
    type: 'meta:update',
    connectedClients: clients.size,
    totalConnections,
  });
}

/**
 * Send a JSON message to a specific WebSocket.
 */
function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Get current connection stats (for /api/status).
 */
function getWsStats() {
  return {
    connected: clients.size,
    totalConnections,
    totalMessages,
  };
}

module.exports = { initWebSocket, getWsStats };
