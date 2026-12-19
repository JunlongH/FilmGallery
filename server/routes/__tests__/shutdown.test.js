const fs = require('fs');
const path = require('path');

test('shutdown is only wired through parent IPC and bounded signals', () => {
  const server = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
  const electron = fs.readFileSync(path.join(__dirname, '../../../electron-main.js'), 'utf8');
  expect(server).not.toMatch(/app\.use\(['"]\/api\/shutdown/);
  expect(server).toMatch(/filmgallery-shutdown/);
  expect(electron).toMatch(/filmgallery-shutdown/);
  expect(electron).toMatch(/child\.kill\('SIGKILL'\)/);
});
