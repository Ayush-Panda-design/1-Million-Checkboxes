const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-jwt-secret';

/**
 * Verify JWT from Authorization header or cookie.
 * Sets req.user if valid.
 */
function verifyToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const tokenFromHeader = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : null;
  const tokenFromCookie = req.cookies?.token;
  const token = tokenFromHeader || tokenFromCookie;

  if (!token) {
    req.user = null;
    return next();
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    req.user = null;
    next();
  }
}

/**
 * Require authentication — returns 401 if not authenticated.
 */
function requireAuth(req, res, next) {
  verifyToken(req, res, () => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    next();
  });
}

/**
 * Verify WebSocket token.
 * Returns decoded user or null.
 */
function verifyWsToken(token) {
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }
}

/**
 * Generate a JWT for a user.
 */
function generateToken(user) {
  return jwt.sign(
    {
      id: user.id,
      displayName: user.displayName,
      email: user.email,
      avatar: user.avatar,
    },
    JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRY || '24h' }
  );
}

module.exports = {
  verifyToken,
  requireAuth,
  verifyWsToken,
  generateToken,
};
