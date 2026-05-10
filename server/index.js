require('dotenv').config();
const http = require('http');
const app = require('./app');
const { initWebSocket } = require('./sockets/wsHandler');
const { connectRedis } = require('./services/redisService');
const { initPubSub } = require('./services/pubSubService');

const PORT = process.env.PORT || 3000;

async function bootstrap() {
  try {
    // Connect Redis
    await connectRedis();
    console.log('[Redis] Connected successfully');

    // Initialize Pub/Sub subscriber
    await initPubSub();
    console.log('[PubSub] Subscriber initialized');

    // Create HTTP server
    const server = http.createServer(app);

    // Attach WebSocket
    initWebSocket(server);
    console.log('[WebSocket] Server initialized');

    server.listen(PORT, () => {
      console.log(`\n🚀 Million Checkboxes running on http://localhost:${PORT}`);
      console.log(`📦 Redis: ${process.env.REDIS_URL || 'redis://localhost:6379'}`);
      console.log(`🔲 Grid: ${process.env.GRID_SIZE || 1000}x${process.env.GRID_SIZE || 1000}`);
      console.log(`🔒 Demo Mode: ${process.env.DEMO_MODE === 'true' ? 'ON' : 'OFF'}\n`);
    });

    // Graceful shutdown
    process.on('SIGTERM', async () => {
      console.log('[Server] SIGTERM received, shutting down gracefully...');
      server.close(() => process.exit(0));
    });

    process.on('SIGINT', async () => {
      console.log('\n[Server] SIGINT received, shutting down gracefully...');
      server.close(() => process.exit(0));
    });

  } catch (err) {
    console.error('[Server] Fatal startup error:', err);
    process.exit(1);
  }
}

bootstrap();
