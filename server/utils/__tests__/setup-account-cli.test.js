const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAuthStore } = require('../auth-account');

test('stdin bootstrap creates one account and never replaces it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-cli-'));
  try {
    const script = path.join(__dirname, '../../scripts/setup-account.js');
    const env = { ...process.env, AUTH_ACCOUNT_FILE: path.join(dir, 'account.json') };
    const run = body => spawnSync(process.execPath, [script], { input: JSON.stringify(body), encoding: 'utf8', env });
    expect(run({ username: 'owner', password: 'first-password-123' }).status).toBe(0);
    expect(run({ username: 'other', password: 'second-password-123' }).status).toBe(1);
    const store = createAuthStore({ file: env.AUTH_ACCOUNT_FILE });
    expect(store.verifyCredentials('owner', 'first-password-123')).toBe(true);
    expect(store.verifyCredentials('other', 'second-password-123')).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
