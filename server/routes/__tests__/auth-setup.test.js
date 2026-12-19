const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createAuthStore } = require('../../utils/auth-account');
const { createAuthSettingsRouter } = require('../auth-settings');

test('setup requires managed credential even for loopback and refuses forwarded requests', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-setup-'));
  try {
    const store = createAuthStore({ file: path.join(dir, 'account.json') });
    const app = express(); app.use(express.json());
    app.use('/api/auth', createAuthSettingsRouter({ accountStore: store, setupToken: 'test-secret' }));
    const body = { username: 'owner', password: 'test-password-123' };
    const status = () => request(app).get('/api/auth/status').set('Host', '127.0.0.1');
    const noToken = await status();
    expect(noToken.body).toEqual({ ok: true, configured: false, can_setup: false });
    expect(noToken.headers['cache-control']).toBe('no-store');
    const trusted = await status().set('X-FG-Setup-Token', 'test-secret');
    expect(trusted.body.can_setup).toBe(true);
    expect(JSON.stringify(trusted.body)).not.toContain('test-secret');
    expect((await status().set('X-FG-Setup-Token', 'test-secret').set('X-Forwarded-For', '198.51.100.1')).body.can_setup).toBe(false);
    expect((await status().set('Host', 'example.invalid').set('X-FG-Setup-Token', 'test-secret')).body.can_setup).toBe(false);
    expect((await request(app).post('/api/auth/setup').set('Host', '127.0.0.1').send(body)).status).toBe(404);
    expect((await request(app).post('/api/auth/setup').set('Host', '127.0.0.1').set('X-FG-Setup-Token', 'test-secret').set('X-Forwarded-For', '198.51.100.1').send(body)).status).toBe(404);
    expect((await request(app).post('/api/auth/setup').set('Host', '127.0.0.1').set('X-FG-Setup-Token', 'test-secret').send(body)).status).toBe(201);
    expect(() => store.createAccount('another-password-123', 'attacker')).toThrow();
    expect(store.verifyCredentials('owner', body.password)).toBe(true);
    expect((await status().set('X-FG-Setup-Token', 'test-secret')).body.can_setup).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
