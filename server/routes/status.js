const express = require('express');
const { getClient, getStats, GRID_SIZE, TOTAL_BOXES } = require('../services/redisService');

const router = express.Router();

/**
 * GET /api/status
 * System health check — used by frontend to show live stats.
 */
router.get('/', async (req, res) => {
  let redisOk = false;
  let redisLatency = null;

  try {
    const redis = getClient();
    const start = Date.now();
    await redis.ping();
    redisLatency = Date.now() - start;
    redisOk = true;
  } catch {
    redisOk = false;
  }

  let stats = null;
  try {
    stats = await getStats();
  } catch {
    stats = { totalBoxes: TOTAL_BOXES, gridSize: GRID_SIZE };
  }

  res.json({
    status: redisOk ? 'ok' : 'degraded',
    uptime: Math.floor(process.uptime()),
    redis: {
      connected: redisOk,
      latencyMs: redisLatency,
    },
    grid: {
      size: GRID_SIZE,
      total: TOTAL_BOXES,
    },
    stats,
    timestamp: new Date().toISOString(),
  });
});

module.exports = router;
