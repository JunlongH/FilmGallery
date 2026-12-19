const fs = require('fs');
const os = require('os');
const path = require('path');
const mockTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-ai-keystore-'));
jest.mock('../../config/db-config', () => ({ getDbPath: () => require('path').join(mockTemp, 'film.db') }));
jest.mock('electron', () => ({}), { virtual: true });
const store = require('../ai-keystore');
afterAll(() => fs.rmSync(mockTemp, { recursive: true, force: true }));
test('NAS key survives reload, authenticates ciphertext and leaves legacy keys readable', () => {
  const cipher = store.encryptApiKey('legacy-secret');
  expect(cipher).toMatch(/^aes:/);
  expect(cipher).not.toContain('legacy-secret');
  jest.resetModules();
  expect(require('../ai-keystore').decryptApiKey(cipher)).toBe('legacy-secret');
  expect(store.decryptApiKey('legacy-secret')).toBe('legacy-secret');
  const data = Buffer.from(cipher.slice(4), 'base64'); data[data.length - 1] ^= 1;
  expect(() => store.decryptApiKey('aes:' + data.toString('base64'))).toThrow();
});

