const express = require('express');
const passport = require('passport');
const { v4: uuidv4 } = require('uuid');
const { generateToken } = require('../middleware/auth');

const router = express.Router();
const DEMO_MODE = process.env.DEMO_MODE === 'true';

// ─── Google OAuth ─────────────────────────────────────────────────────────────

router.get('/google',
  passport.authenticate('google', { scope: ['profile', 'email'] })
);

router.get('/google/callback',
  passport.authenticate('google', { failureRedirect: '/?error=auth_failed' }),
  (req, res) => {
    const token = generateToken(req.user);
    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      maxAge: 24 * 60 * 60 * 1000,
    });
    res.redirect('/?login=success');
  }
);

// ─── Demo Login (no real OAuth) ───────────────────────────────────────────────

router.post('/demo/login', (req, res) => {
  const { username } = req.body;

  if (!username || username.length < 2 || username.length > 32) {
    return res.status(400).json({ error: 'Username must be 2–32 characters' });
  }

  // Sanitize
  const safeName = username.replace(/[^a-zA-Z0-9_\- ]/g, '').trim();
  if (!safeName) {
    return res.status(400).json({ error: 'Invalid username' });
  }

  const user = {
    id: `demo_${uuidv4().slice(0, 8)}`,
    displayName: safeName,
    email: null,
    avatar: null,
    provider: 'demo',
  };

  const token = generateToken(user);

  res.cookie('token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    maxAge: 24 * 60 * 60 * 1000,
  });

  res.json({ token, user });
});

// ─── Get current user ─────────────────────────────────────────────────────────

router.get('/me', (req, res) => {
  const authHeader = req.headers['authorization'];
  const tokenFromHeader = authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7)
    : null;
  const token = tokenFromHeader || req.cookies?.token;

  if (!token) {
    return res.json({ user: null });
  }

  try {
    const jwt = require('jsonwebtoken');
    const user = jwt.verify(token, process.env.JWT_SECRET || 'dev-jwt-secret');
    return res.json({ user });
  } catch {
    return res.json({ user: null });
  }
});

// ─── Logout ───────────────────────────────────────────────────────────────────

router.post('/logout', (req, res) => {
  res.clearCookie('token');
  req.logout?.(() => {});
  res.json({ success: true });
});

// ─── Token endpoint (return token for WS auth) ────────────────────────────────

router.get('/token', (req, res) => {
  const token = req.cookies?.token;
  if (!token) return res.json({ token: null });

  try {
    const jwt = require('jsonwebtoken');
    jwt.verify(token, process.env.JWT_SECRET || 'dev-jwt-secret');
    return res.json({ token });
  } catch {
    return res.json({ token: null });
  }
});

module.exports = router;
