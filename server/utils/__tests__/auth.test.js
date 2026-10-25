const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAuthStore, SESSION_TTL_MS } = require('../auth-account');
const { createAuthMiddleware } = require('../auth');

describe('account password authentication', () => {
  test('requires valid credentials and invalidates sessions after logout/password change', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'filmgallery-auth-jest-'));
    try {
      const file = path.join(dir, 'account.json');
      const store = createAuthStore({ file });
      store.setPassword('correct horse battery staple', 'alice');
      expect(store.verifyCredentials('alice', 'correct horse battery staple')).toBe(true);
      expect(store.verifyCredentials('alice', 'wrong password')).toBe(false);
      expect(store.verifyCredentials('other', 'correct horse battery staple')).toBe(false);
      const session = store.createSession();
      expect(store.verifySession(session.token)).toBe(true);
      store.revokeSession(session.token);
      expect(store.verifySession(session.token)).toBe(false);
      const old = store.createSession().token;
      store.setPassword('another correct password', 'alice');
      expect(store.verifySession(old)).toBe(false);
      expect(createAuthStore({ file }).verifySession(old)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('persists sessions across restarts and renews active sessions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'filmgallery-auth-jest-'));
    const clock = jest.spyOn(Date, 'now');
    try {
      let now = 1800000000000;
      clock.mockImplementation(() => now);
      const file = path.join(dir, 'account.json');
      const sessionsFile = path.join(dir, 'auth-sessions.json');
      const store = createAuthStore({ file });
      expect(SESSION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
      store.setPassword('correct horse battery staple', 'alice');
      const session = store.createSession();
      expect(session.expiresIn).toBe(SESSION_TTL_MS);
      expect(createAuthStore({ file }).verifySession(session.token)).toBe(true);

      now += 24 * 60 * 60 * 1000;
      expect(store.verifySession(session.token)).toBe(true);
      expect(JSON.parse(fs.readFileSync(sessionsFile, 'utf8'))).toEqual([
        [session.token, now + SESSION_TTL_MS]
      ]);

      now += 29 * 24 * 60 * 60 * 1000;
      expect(createAuthStore({ file }).verifySession(session.token)).toBe(true);

      const inactive = store.createSession().token;
      now += SESSION_TTL_MS + 1;
      expect(createAuthStore({ file }).verifySession(inactive)).toBe(false);
    } finally {
      clock.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refreshes cookie sessions without adding cookies to bearer responses', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'filmgallery-auth-jest-'));
    try {
      const store = createAuthStore({ file: path.join(dir, 'account.json') });
      store.setPassword('correct horse battery staple', 'alice');
      const token = store.createSession().token;
      const auth = createAuthMiddleware({ accountStore: store, allowPublicRoutes: false, allowLoopback: false });
      const makeResponse = () => ({
        headers: {},
        setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; }
      });
      const cookieReq = {
        path: '/api/photos',
        get: name => name === 'cookie' ? `fg_session=${token}` : ''
      };
      const cookieRes = makeResponse();
      let passed = false;
      auth(cookieReq, cookieRes, () => { passed = true; });
      expect(passed).toBe(true);
      expect(cookieRes.headers['set-cookie']).toContain('Max-Age=2592000');

      const bearerReq = {
        path: '/api/photos',
        get: name => name === 'authorization' ? `Bearer ${token}` : ''
      };
      const bearerRes = makeResponse();
      auth(bearerReq, bearerRes, () => {});
      expect(bearerRes.headers['set-cookie']).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('protects mounted upload paths even when public API paths are enabled', () => {
    const store = createAuthStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'filmgallery-auth-')), 'account.json') });
    const auth = createAuthMiddleware({ accountStore: store, allowPublicRoutes: false, allowLoopback: false });
    for (const requestPath of ['/uploads/photo.jpg', '/api/health']) {
      const req = { path: requestPath, get: () => '', ip: '203.0.113.5' };
      const res = { headers: {}, status(code) { this.statusCode = code; return this; }, setHeader(name, value) { this.headers[name.toLowerCase()] = value; }, json(body) { this.body = body; } };
      let passed = false;
      auth(req, res, () => { passed = true; });
      expect(passed).toBe(false);
      expect(res.statusCode).toBe(401);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });
});
