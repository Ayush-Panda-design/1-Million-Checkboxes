const Redis = require('ioredis');

let client = null;
let publisherClient = null;

const GRID_SIZE = parseInt(process.env.GRID_SIZE || '1000');
const TOTAL_BOXES = GRID_SIZE * GRID_SIZE;
const CHECKBOX_KEY = 'checkboxes:bits';
const STATS_KEY = 'checkboxes:stats';
const PUBSUB_CHANNEL = 'checkbox:updates';

/**
 * Connect to Redis and initialize clients.
 * Two clients: one for commands, one for pub/sub (ioredis requirement).
 */
async function connectRedis() {
  const url = process.env.REDIS_URL || 'redis://localhost:6379';

  client = new Redis(url, {
    maxRetriesPerRequest: 3,
    retryStrategy: (times) => Math.min(times * 100, 3000),
    lazyConnect: false,
  });

  publisherClient = new Redis(url, {
    maxRetriesPerRequest: 3,
    retryStrategy: (times) => Math.min(times * 100, 3000),
  });

  await client.ping();
  await publisherClient.ping();

  // Ensure bit field is initialized
  const exists = await client.exists(CHECKBOX_KEY);
  if (!exists) {
    // Initialize all bits to 0 using a zero-filled string
    // Redis BITFIELD uses a compact bit array — ideal for 1M booleans
    // 1,000,000 bits = ~122 KB of Redis memory
    console.log(`[Redis] Initializing ${TOTAL_BOXES} checkbox bits...`);
    await client.set(CHECKBOX_KEY, Buffer.alloc(Math.ceil(TOTAL_BOXES / 8), 0));
    await client.hset(STATS_KEY, { total_toggles: 0, checked_count: 0 });
    console.log('[Redis] Checkbox state initialized');
  }
}

function getClient() {
  if (!client) throw new Error('Redis not connected');
  return client;
}

function getPublisher() {
  if (!publisherClient) throw new Error('Redis publisher not connected');
  return publisherClient;
}

/**
 * Toggle a checkbox bit atomically using a Lua script.
 * Returns the NEW bit value (0 or 1).
 * Uses BITFIELD for O(1) access.
 */
async function toggleCheckbox(index) {
  if (index < 0 || index >= TOTAL_BOXES) {
    throw new Error(`Index ${index} out of range [0, ${TOTAL_BOXES - 1}]`);
  }

  // Lua script for atomic read-flip-write
  const luaScript = `
    local key = KEYS[1]
    local idx = tonumber(ARGV[1])
    local current = redis.call('GETBIT', key, idx)
    local newval = 1 - current
    redis.call('SETBIT', key, idx, newval)
    
    -- Update stats
    local statsKey = KEYS[2]
    if newval == 1 then
      redis.call('HINCRBY', statsKey, 'checked_count', 1)
    else
      redis.call('HINCRBY', statsKey, 'checked_count', -1)
    end
    redis.call('HINCRBY', statsKey, 'total_toggles', 1)
    
    return newval
  `;

  const newValue = await client.eval(luaScript, 2, CHECKBOX_KEY, STATS_KEY, index);
  return parseInt(newValue);
}

/**
 * Set a specific checkbox state directly.
 */
async function setCheckbox(index, value) {
  if (index < 0 || index >= TOTAL_BOXES) {
    throw new Error(`Index ${index} out of range`);
  }
  const bit = value ? 1 : 0;
  await client.setbit(CHECKBOX_KEY, index, bit);
  return bit;
}

/**
 * Get state of a single checkbox.
 */
async function getCheckbox(index) {
  const bit = await client.getbit(CHECKBOX_KEY, index);
  return bit === 1;
}

/**
 * Get the full checkbox state as a Buffer (raw bits).
 * Efficient: sends ~122KB for 1M checkboxes.
 */
async function getAllCheckboxes() {
  const buf = await client.getBuffer(CHECKBOX_KEY);
  return buf || Buffer.alloc(Math.ceil(TOTAL_BOXES / 8), 0);
}

/**
 * Get a range of checkbox states as a compact object.
 * Used for paginated/chunked initial load.
 */
async function getCheckboxRange(startIndex, count) {
  const endIndex = Math.min(startIndex + count - 1, TOTAL_BOXES - 1);
  const states = [];

  // Batch GETBIT operations using pipeline
  const pipeline = client.pipeline();
  for (let i = startIndex; i <= endIndex; i++) {
    pipeline.getbit(CHECKBOX_KEY, i);
  }
  const results = await pipeline.exec();

  for (let i = 0; i < results.length; i++) {
    if (results[i][1] === 1) {
      states.push(startIndex + i); // Only return checked indices (sparse)
    }
  }
  return states;
}

/**
 * Get system statistics.
 */
async function getStats() {
  const stats = await client.hgetall(STATS_KEY);
  return {
    totalToggles: parseInt(stats?.total_toggles || 0),
    checkedCount: parseInt(stats?.checked_count || 0),
    totalBoxes: TOTAL_BOXES,
    gridSize: GRID_SIZE,
  };
}

/**
 * Publish an update to all server instances via Pub/Sub.
 */
async function publishUpdate(payload) {
  await publisherClient.publish(PUBSUB_CHANNEL, JSON.stringify(payload));
}

module.exports = {
  connectRedis,
  getClient,
  getPublisher,
  toggleCheckbox,
  setCheckbox,
  getCheckbox,
  getAllCheckboxes,
  getCheckboxRange,
  getStats,
  publishUpdate,
  PUBSUB_CHANNEL,
  TOTAL_BOXES,
  GRID_SIZE,
};
