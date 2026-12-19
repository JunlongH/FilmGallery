const fs = require('node:fs/promises');

const parentPid = Number(process.argv[2]);
const profile = process.argv[3];
if (!Number.isSafeInteger(parentPid) || parentPid < 1 || !profile) process.exit(2);

const timer = setInterval(async () => {
  try {
    process.kill(parentPid, 0);
  } catch (err) {
    if (err.code !== 'ESRCH') return;
    clearInterval(timer);
    try {
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } catch { /* best-effort cleanup after Electron releases its profile lock */ }
  }
}, 150);
