const Redis = require('ioredis');
const { PUBSUB_CHANNEL } = require('./redisService');

let subscriberClient = null;
const messageHandlers = new Set();

/**
 * Initialize the Redis Pub/Sub subscriber.
 * Separate from the main client (ioredis requirement for subscribe mode).
 */
async function initPubSub() {
  const url = process.env.REDIS_URL || 'redis://localhost:6379';

  subscriberClient = new Redis(url, {
    maxRetriesPerRequest: null, // Subscriber should retry forever
    retryStrategy: (times) => Math.min(times * 100, 5000),
  });

  subscriberClient.on('error', (err) => {
    console.error('[PubSub] Subscriber error:', err.message);
  });

  subscriberClient.on('reconnecting', () => {
    console.log('[PubSub] Reconnecting subscriber...');
  });

  await subscriberClient.subscribe(PUBSUB_CHANNEL);
  console.log(`[PubSub] Subscribed to channel: ${PUBSUB_CHANNEL}`);

  // Route messages to all registered handlers
  subscriberClient.on('message', (channel, message) => {
    if (channel !== PUBSUB_CHANNEL) return;

    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch (err) {
      console.error('[PubSub] Failed to parse message:', message);
      return;
    }

    for (const handler of messageHandlers) {
      try {
        handler(parsed);
      } catch (err) {
        console.error('[PubSub] Handler error:', err.message);
      }
    }
  });
}

/**
 * Register a handler for incoming Pub/Sub messages.
 * Returns an unsubscribe function.
 */
function onMessage(handler) {
  messageHandlers.add(handler);
  return () => messageHandlers.delete(handler);
}

module.exports = {
  initPubSub,
  onMessage,
};
