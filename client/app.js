/**
 * 1 Million Checkboxes — Frontend Application
 * 
 * Architecture:
 *   - Canvas-based rendering (NOT DOM elements) — handles 1M boxes efficiently
 *   - Binary state buffer (1 bit per box via Uint8Array)
 *   - WebSocket client with reconnect logic
 *   - Batch update queue to coalesce rapid redraws
 *   - Virtualized rendering (only visible cells drawn)
 */

'use strict';

// ─── Constants ────────────────────────────────────────────────────────────────

const GRID_SIZE = 1000;
const TOTAL_BOXES = GRID_SIZE * GRID_SIZE;
const MIN_CELL_PX = 2;
const MAX_CELL_PX = 24;
const DEFAULT_CELL_PX = 6;

// ─── State ─────────────────────────────────────────────────────────────────── 

const state = {
  // Bit state: 1 bit per checkbox, packed in Uint8Array
  bits: new Uint8Array(Math.ceil(TOTAL_BOXES / 8)),
  // Cells toggled by current user (for highlight-mine)
  myToggles: new Set(),
  cellPx: DEFAULT_CELL_PX,
  highlightMine: false,
  user: null,
  token: null,
  wsConnected: false,
  wsReconnectAttempts: 0,
  ws: null,
  pingTs: null,
  // Batch render queue
  dirtySet: new Set(),
  rafPending: false,
  // Stats
  checkedCount: 0,
  connectedClients: 0,
  totalToggles: 0,
  // FPS tracking
  frameTimes: [],
  lastFrameTime: performance.now(),
};

// ─── DOM Refs ──────────────────────────────────────────────────────────────── 

const $canvas = document.getElementById('grid-canvas');
const $ctx = $canvas.getContext('2d');
const $container = document.getElementById('grid-container');
const $loading = document.getElementById('grid-loading');
const $connectionBadge = document.getElementById('connection-badge');
const $usersBadge = document.getElementById('users-badge');
const $authZone = document.getElementById('auth-zone');
const $loginModal = document.getElementById('login-modal');
const $modalClose = document.getElementById('modal-close');
const $btnLogin = document.getElementById('btn-login');
const $demoUsername = document.getElementById('demo-username');
const $btnDemoLogin = document.getElementById('btn-demo-login');
const $rateToast = document.getElementById('rate-toast');
const $toastMsg = document.getElementById('toast-msg');
const $activityFeed = document.getElementById('activity-feed');
const $statChecked = document.getElementById('stat-checked');
const $statTotal = document.getElementById('stat-total');
const $statToggles = document.getElementById('stat-toggles');
const $progressBar = document.getElementById('progress-bar');
const $progressLabel = document.getElementById('progress-label');
const $viewportInfo = document.getElementById('viewport-info');
const $zoomIn = document.getElementById('zoom-in');
const $zoomOut = document.getElementById('zoom-out');
const $zoomLabel = document.getElementById('zoom-label');
const $highlightMine = document.getElementById('highlight-mine');
const $debugWs = document.getElementById('debug-ws');
const $debugLatency = document.getElementById('debug-latency');
const $debugFps = document.getElementById('debug-fps');

// ─── Bit Operations ────────────────────────────────────────────────────────── 

function getBit(index) {
  const byte = index >> 3;
  const bit = 7 - (index & 7);
  return (state.bits[byte] >> bit) & 1;
}

function setBit(index, value) {
  const byte = index >> 3;
  const bit = 7 - (index & 7);
  if (value) {
    state.bits[byte] |= (1 << bit);
  } else {
    state.bits[byte] &= ~(1 << bit);
  }
}

function toggleBit(index) {
  const byte = index >> 3;
  const bit = 7 - (index & 7);
  const old = (state.bits[byte] >> bit) & 1;
  if (old) {
    state.bits[byte] &= ~(1 << bit);
  } else {
    state.bits[byte] |= (1 << bit);
  }
  return old ^ 1; // new value
}

// ─── Canvas Rendering ─────────────────────────────────────────────────────── 

function resizeCanvas() {
  const totalPx = GRID_SIZE * state.cellPx;
  $canvas.width = totalPx;
  $canvas.height = totalPx;
}

/**
 * Full redraw — only draw visible region for performance.
 */
function renderAll() {
  const px = state.cellPx;
  const scrollLeft = $container.scrollLeft;
  const scrollTop = $container.scrollTop;
  const viewW = $container.clientWidth;
  const viewH = $container.clientHeight;

  // Compute visible cell range
  const colStart = Math.max(0, Math.floor(scrollLeft / px));
  const colEnd = Math.min(GRID_SIZE - 1, Math.ceil((scrollLeft + viewW) / px));
  const rowStart = Math.max(0, Math.floor(scrollTop / px));
  const rowEnd = Math.min(GRID_SIZE - 1, Math.ceil((scrollTop + viewH) / px));

  updateViewportInfo(rowStart, rowEnd, colStart, colEnd);

  // Batch draw by state to minimize context switches
  // Pass 1: unchecked cells
  $ctx.fillStyle = '#1e1e2a';
  for (let row = rowStart; row <= rowEnd; row++) {
    for (let col = colStart; col <= colEnd; col++) {
      const idx = row * GRID_SIZE + col;
      if (!getBit(idx)) {
        $ctx.fillRect(col * px, row * px, px - 1, px - 1);
      }
    }
  }

  // Pass 2: checked cells
  $ctx.fillStyle = '#6c63ff';
  for (let row = rowStart; row <= rowEnd; row++) {
    for (let col = colStart; col <= colEnd; col++) {
      const idx = row * GRID_SIZE + col;
      if (getBit(idx)) {
        const isMine = state.highlightMine && state.myToggles.has(idx);
        $ctx.fillStyle = isMine ? '#00d4b4' : '#6c63ff';
        $ctx.fillRect(col * px, row * px, px - 1, px - 1);
      }
    }
  }
}

/**
 * Render a single cell — called for incremental updates.
 */
function renderCell(index) {
  const px = state.cellPx;
  const row = Math.floor(index / GRID_SIZE);
  const col = index % GRID_SIZE;
  const checked = getBit(index);
  const isMine = state.highlightMine && state.myToggles.has(index);

  $ctx.fillStyle = checked
    ? (isMine ? '#00d4b4' : '#6c63ff')
    : '#1e1e2a';
  $ctx.fillRect(col * px, row * px, px - 1, px - 1);
}

/**
 * Schedule a batched render of dirty cells.
 */
function scheduleRender(indices) {
  for (const i of indices) state.dirtySet.add(i);
  if (!state.rafPending) {
    state.rafPending = true;
    requestAnimationFrame(flushDirty);
  }
}

function flushDirty() {
  state.rafPending = false;
  const now = performance.now();
  state.frameTimes.push(now - state.lastFrameTime);
  if (state.frameTimes.length > 60) state.frameTimes.shift();
  state.lastFrameTime = now;

  for (const idx of state.dirtySet) {
    renderCell(idx);
  }
  state.dirtySet.clear();
}

// ─── Stats UI ─────────────────────────────────────────────────────────────── 

function updateStats() {
  const pct = ((state.checkedCount / TOTAL_BOXES) * 100).toFixed(3);
  $statChecked.textContent = state.checkedCount.toLocaleString();
  $statTotal.textContent = TOTAL_BOXES.toLocaleString();
  $statToggles.textContent = state.totalToggles.toLocaleString();
  $progressBar.style.width = `${pct}%`;
  $progressLabel.textContent = `${pct}% checked`;
}

function updateViewportInfo(r0, r1, c0, c1) {
  $viewportInfo.textContent = `Viewing rows ${r0}–${r1}, cols ${c0}–${c1} (${(r1-r0+1)*(c1-c0+1)} cells)`;
}

function updateConnectionStatus(connected) {
  state.wsConnected = connected;
  $connectionBadge.textContent = connected ? '● LIVE' : '● OFFLINE';
  $connectionBadge.classList.toggle('connected', connected);
  $debugWs.textContent = `WS: ${connected ? 'connected' : 'disconnected'}`;
}

// ─── WebSocket Client ─────────────────────────────────────────────────────── 

function connectWebSocket() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const tokenParam = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  const url = `${protocol}//${location.host}/ws${tokenParam}`;

  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  ws.onopen = () => {
    state.wsReconnectAttempts = 0;
    updateConnectionStatus(true);
    console.log('[WS] Connected');
    // Start periodic ping
    state._pingInterval = setInterval(sendPing, 15000);
  };

  ws.onclose = (ev) => {
    clearInterval(state._pingInterval);
    updateConnectionStatus(false);
    console.log('[WS] Disconnected:', ev.code, ev.reason);
    scheduleReconnect();
  };

  ws.onerror = (err) => {
    console.error('[WS] Error:', err);
  };

  ws.onmessage = (ev) => {
    // Binary message = initial state buffer
    if (ev.data instanceof ArrayBuffer) {
      handleBinaryState(new Uint8Array(ev.data));
      return;
    }
    // JSON message
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleMessage(msg);
  };
}

function scheduleReconnect() {
  const delay = Math.min(1000 * Math.pow(2, state.wsReconnectAttempts), 30000);
  state.wsReconnectAttempts++;
  console.log(`[WS] Reconnecting in ${delay}ms (attempt ${state.wsReconnectAttempts})`);
  setTimeout(() => {
    if (!state.wsConnected) connectWebSocket();
  }, delay);
}

function sendPing() {
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.pingTs = Date.now();
    state.ws.send(JSON.stringify({ type: 'ping' }));
  }
}

function sendToggle(index) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showToast('Not connected to server');
    return;
  }
  if (!state.user) {
    openLoginModal();
    return;
  }
  state.ws.send(JSON.stringify({ type: 'checkbox:toggle', index }));
}

// ─── Message Handlers ─────────────────────────────────────────────────────── 

function handleBinaryState(buffer) {
  // Replace entire state buffer
  const len = Math.min(buffer.length, state.bits.length);
  state.bits.set(buffer.subarray(0, len));

  // Count checked
  let count = 0;
  for (let i = 0; i < state.bits.length; i++) {
    let b = state.bits[i];
    while (b) { count += b & 1; b >>= 1; }
  }
  state.checkedCount = count;

  updateStats();
  renderAll();
  $loading.hidden = true;
  console.log(`[Grid] State loaded: ${count} checked`);
}

function handleMessage(msg) {
  switch (msg.type) {
    case 'init':
      state.connectedClients = msg.connectedClients || 0;
      $usersBadge.textContent = `${state.connectedClients} online`;
      // Binary state arrives as next message
      break;

    case 'checkbox:update':
      handleCheckboxUpdate(msg);
      break;

    case 'checkbox:ack':
      // Our own toggle confirmed — apply locally
      handleCheckboxUpdate(msg);
      break;

    case 'meta:update':
      state.connectedClients = msg.connectedClients || 0;
      $usersBadge.textContent = `${state.connectedClients} online`;
      break;

    case 'error':
      if (msg.code === 'RATE_LIMITED') {
        showToast(`⚡ Slow down! Retry in ${msg.retryAfter}s`);
      } else if (msg.code === 'AUTH_REQUIRED') {
        showToast('Sign in to toggle checkboxes');
        openLoginModal();
      } else {
        console.warn('[WS] Error:', msg.message);
      }
      break;

    case 'pong':
      if (state.pingTs) {
        const latency = Date.now() - state.pingTs;
        $debugLatency.textContent = `Latency: ${latency}ms`;
        state.pingTs = null;
      }
      break;

    default:
      break;
  }
}

function handleCheckboxUpdate(msg) {
  const { index, value, userId, displayName } = msg;
  if (typeof index !== 'number') return;

  const oldVal = getBit(index);
  const newVal = value;

  setBit(index, newVal);

  // Update checked count
  if (oldVal !== newVal) {
    state.checkedCount += newVal ? 1 : -1;
    state.totalToggles++;
  }

  updateStats();
  scheduleRender([index]);

  // Activity feed
  if (displayName && userId !== state.user?.id) {
    addActivity(displayName, index, newVal);
  }

  // Track own toggles
  if (userId === state.user?.id) {
    if (newVal) state.myToggles.add(index);
    else state.myToggles.delete(index);
  }
}

// ─── Canvas Interaction ───────────────────────────────────────────────────── 

let isDragging = false;
let lastToggled = -1;

$canvas.addEventListener('mousedown', (e) => {
  isDragging = true;
  handleCanvasClick(e);
});

$canvas.addEventListener('mousemove', (e) => {
  if (!isDragging) return;
  handleCanvasClick(e, true); // drag mode
});

window.addEventListener('mouseup', () => { isDragging = false; lastToggled = -1; });

$canvas.addEventListener('touchstart', (e) => {
  e.preventDefault();
  handleCanvasClick(e.touches[0]);
}, { passive: false });

function handleCanvasClick(e, isDrag = false) {
  const rect = $canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const px = state.cellPx;
  const col = Math.floor(x / px);
  const row = Math.floor(y / px);

  if (col < 0 || col >= GRID_SIZE || row < 0 || row >= GRID_SIZE) return;

  const index = row * GRID_SIZE + col;
  if (isDrag && index === lastToggled) return; // Don't re-toggle in drag
  lastToggled = index;

  sendToggle(index);
}

// Scroll → re-render visible region
$container.addEventListener('scroll', () => {
  requestAnimationFrame(renderAll);
});

// ─── Zoom Controls ────────────────────────────────────────────────────────── 

function setZoom(px) {
  state.cellPx = Math.max(MIN_CELL_PX, Math.min(MAX_CELL_PX, px));
  $zoomLabel.textContent = `${state.cellPx}px`;
  resizeCanvas();
  renderAll();
}

$zoomIn.addEventListener('click', () => setZoom(state.cellPx + (state.cellPx < 4 ? 1 : 2)));
$zoomOut.addEventListener('click', () => setZoom(state.cellPx - (state.cellPx <= 4 ? 1 : 2)));

// Ctrl+scroll zoom
$container.addEventListener('wheel', (e) => {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    setZoom(state.cellPx + (e.deltaY < 0 ? 1 : -1));
  }
}, { passive: false });

$highlightMine.addEventListener('change', () => {
  state.highlightMine = $highlightMine.checked;
  renderAll();
});

// ─── Auth UI ──────────────────────────────────────────────────────────────── 

function openLoginModal() { $loginModal.hidden = false; $demoUsername.focus(); }
function closeLoginModal() { $loginModal.hidden = true; }

$btnLogin.addEventListener('click', openLoginModal);
$modalClose.addEventListener('click', closeLoginModal);
$loginModal.addEventListener('click', (e) => { if (e.target === $loginModal) closeLoginModal(); });

$demoUsername.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $btnDemoLogin.click();
});

$btnDemoLogin.addEventListener('click', async () => {
  const name = $demoUsername.value.trim();
  if (!name) return;

  $btnDemoLogin.disabled = true;
  $btnDemoLogin.textContent = '…';

  try {
    const res = await fetch('/auth/demo/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name }),
      credentials: 'include',
    });
    const data = await res.json();
    if (res.ok) {
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem('mcb_token', data.token);
      updateAuthUI();
      closeLoginModal();
      // Re-auth WebSocket
      if (state.ws?.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify({ type: 'auth:refresh', token: data.token }));
      } else {
        reconnectWsWithToken();
      }
    } else {
      alert(data.error || 'Login failed');
    }
  } catch (err) {
    alert('Network error');
  } finally {
    $btnDemoLogin.disabled = false;
    $btnDemoLogin.textContent = 'Enter';
  }
});

function updateAuthUI() {
  if (state.user) {
    $authZone.innerHTML = `
      <div class="user-chip">
        <span class="user-name">${escapeHtml(state.user.displayName)}</span>
      </div>
      <button class="btn btn-logout" id="btn-logout">Sign out</button>
    `;
    document.getElementById('btn-logout')?.addEventListener('click', logout);
  } else {
    $authZone.innerHTML = `<button class="btn btn-login" id="btn-login">Sign In to Play</button>`;
    document.getElementById('btn-login')?.addEventListener('click', openLoginModal);
  }
}

async function logout() {
  await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
  state.user = null;
  state.token = null;
  state.myToggles.clear();
  localStorage.removeItem('mcb_token');
  updateAuthUI();
  reconnectWsWithToken();
}

function reconnectWsWithToken() {
  if (state.ws) {
    state.ws.onclose = null;
    state.ws.close();
  }
  clearInterval(state._pingInterval);
  connectWebSocket();
}

// ─── Activity Feed ────────────────────────────────────────────────────────── 

const MAX_ACTIVITY = 5;

function addActivity(displayName, index, value) {
  const row = Math.floor(index / GRID_SIZE) + 1;
  const col = (index % GRID_SIZE) + 1;
  const action = value ? '✓' : '✗';

  const el = document.createElement('div');
  el.className = 'activity-item';
  el.innerHTML = `<span class="user">${escapeHtml(displayName)}</span> ${action} <span class="idx">[${row},${col}]</span>`;
  $activityFeed.prepend(el);

  // Limit entries
  while ($activityFeed.children.length > MAX_ACTIVITY) {
    $activityFeed.lastChild.remove();
  }

  // Fade out after 4s
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 500);
  }, 4000);
}

// ─── Toast ────────────────────────────────────────────────────────────────── 

let _toastTimer = null;

function showToast(msg, ms = 3000) {
  $toastMsg.textContent = msg;
  $rateToast.hidden = false;
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => { $rateToast.hidden = true; }, ms);
}

// ─── FPS Counter ──────────────────────────────────────────────────────────── 

setInterval(() => {
  if (state.frameTimes.length < 2) return;
  const avg = state.frameTimes.reduce((a, b) => a + b, 0) / state.frameTimes.length;
  const fps = avg > 0 ? Math.round(1000 / avg) : 0;
  $debugFps.textContent = `FPS: ${fps}`;
}, 1000);

// ─── Helpers ──────────────────────────────────────────────────────────────── 

function escapeHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ─── Init ─────────────────────────────────────────────────────────────────── 

async function init() {
  // Try to restore session
  const stored = localStorage.getItem('mcb_token');
  if (stored) {
    try {
      const res = await fetch('/auth/me', {
        headers: { 'Authorization': `Bearer ${stored}` },
        credentials: 'include',
      });
      const data = await res.json();
      if (data.user) {
        state.user = data.user;
        state.token = stored;
      } else {
        localStorage.removeItem('mcb_token');
      }
    } catch { /* ignore */ }
  }

  updateAuthUI();
  resizeCanvas();
  connectWebSocket();

  // Fetch stats periodically (even without WS)
  fetchStats();
  setInterval(fetchStats, 15000);

  // Handle window resize
  window.addEventListener('resize', () => {
    renderAll();
  });

  // Keyboard nav: arrow keys to scroll, space to toggle
  $canvas.addEventListener('keydown', (e) => {
    if (e.code === 'Space') e.preventDefault(); // prevent page scroll
  });
}

async function fetchStats() {
  try {
    const res = await fetch('/api/status', { credentials: 'include' });
    const data = await res.json();
    if (data.stats) {
      state.totalToggles = data.stats.totalToggles || 0;
      if (!state.wsConnected) {
        // Only update checked count from REST if WS not updating it
        state.checkedCount = data.stats.checkedCount || 0;
        updateStats();
      } else {
        $statToggles.textContent = state.totalToggles.toLocaleString();
      }
    }
  } catch { /* silently ignore */ }
}

init();
