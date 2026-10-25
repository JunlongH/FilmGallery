'use strict';

const { isLoopback } = require('./network');
const { SESSION_TTL_MS } = require('./auth-account');

function tokenFromRequest(req) {
  const header = req.get('authorization') || '';
  const match = /^Bearer\s+([^\s]+)$/i.exec(header);
  if (match) return match[1];
  const cookie = req.get('cookie') || '';
  const cookieMatch = /(?:^|;\s*)fg_session=([^;]+)/.exec(cookie);
  if (!cookieMatch) return null;
  try { return decodeURIComponent(cookieMatch[1]); } catch (_) { return null; }
}

function sessionCookie(req, token, maxAge) {
  const forwardedProto = req.get ? req.get('x-forwarded-proto') : req.headers && req.headers['x-forwarded-proto'];
  const secure = process.env.FG_COOKIE_SECURE === '1' || req.secure || forwardedProto === 'https';
  return `fg_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=${secure ? 'None' : 'Lax'}; Max-Age=${Math.floor(maxAge / 1000)}${secure ? '; Secure' : ''}`;
}

function isPublicAuthPath(req) {
  return /^\/api\/auth\/(?:login|setup|status)$/.test(req.path) || req.path === '/api/discover' || /^\/api\/health\/?$/.test(req.path);
}

function createAuthMiddleware({ accountStore, allowPublicRoutes = true, allowLoopback = true }) {
  if (!accountStore) throw new TypeError('accountStore is required');
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // Keep loopback bypass opt-in only. A local tunnel connector also appears
    // as loopback, so the production server passes allowLoopback: false.
    if (allowLoopback && isLoopback(req.ip || (req.socket && req.socket.remoteAddress))) {
      const token = tokenFromRequest(req);
      if (token) req.auth = { token };
      return next();
    }
    if (allowPublicRoutes && isPublicAuthPath(req)) return next();
    const token = tokenFromRequest(req);
    let validSession = false;
    try { validSession = !!(token && accountStore.verifySession(token)); } catch (_) {
      return res.status(503).json({ ok: false, error: 'Authentication unavailable' });
    }
    if (validSession) {
      req.auth = { token };
      if (!/^Bearer\s+/i.test(req.get('authorization') || '')) {
        res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_TTL_MS));
      }
      return next();
    }
    return res.status(401).json({ ok: false, error: 'Authentication required' });
  };
}

module.exports = { createAuthMiddleware, sessionCookie, tokenFromRequest };
