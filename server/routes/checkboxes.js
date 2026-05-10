const express = require('express');
const {
  getCheckbox,
  getCheckboxRange,
  getAllCheckboxes,
  getStats,
  TOTAL_BOXES,
  GRID_SIZE,
} = require('../services/redisService');
const { verifyToken, requireAuth } = require('../middleware/auth');

const router = express.Router();

// Apply token verification to all routes
router.use(verifyToken);

/**
 * GET /api/checkboxes/state
 * Returns full checkbox state as a compact binary buffer.
 * Efficient: ~122KB for 1M checkboxes (1 bit per checkbox).
 */
router.get('/state', async (req, res) => {
  try {
    const buf = await getAllCheckboxes();
    res.set('Content-Type', 'application/octet-stream');
    res.set('X-Grid-Size', GRID_SIZE);
    res.set('X-Total-Boxes', TOTAL_BOXES);
    res.send(buf);
  } catch (err) {
    console.error('[Checkboxes] State fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch state' });
  }
});

/**
 * GET /api/checkboxes/range
 * Paginated checkbox state — returns only checked indices in range.
 * Query: ?start=0&count=10000
 */
router.get('/range', async (req, res) => {
  try {
    const start = Math.max(0, parseInt(req.query.start || '0'));
    const count = Math.min(10000, Math.max(1, parseInt(req.query.count || '10000')));

    const checkedIndices = await getCheckboxRange(start, count);
    res.json({
      start,
      count,
      checked: checkedIndices,
      totalBoxes: TOTAL_BOXES,
    });
  } catch (err) {
    console.error('[Checkboxes] Range fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch range' });
  }
});

/**
 * GET /api/checkboxes/stats
 * Returns aggregate statistics.
 */
router.get('/stats', async (req, res) => {
  try {
    const stats = await getStats();
    res.json(stats);
  } catch (err) {
    console.error('[Checkboxes] Stats error:', err);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

/**
 * GET /api/checkboxes/:index
 * Get a single checkbox state.
 */
router.get('/:index', async (req, res) => {
  const index = parseInt(req.params.index);
  if (isNaN(index) || index < 0 || index >= TOTAL_BOXES) {
    return res.status(400).json({ error: 'Invalid checkbox index' });
  }

  try {
    const checked = await getCheckbox(index);
    res.json({ index, checked });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch checkbox' });
  }
});

module.exports = router;
