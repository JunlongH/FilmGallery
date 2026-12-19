const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function check() {
    const root = process.env.DATA_ROOT;
    const mount = fs.readFileSync('/proc/self/mountinfo', 'utf8')
        .split('\n').some(line => line.split(' ')[4] === root);
    assert.ok(mount, 'Missing NAS library mount');
    assert.ok(fs.statSync(path.join(root, 'film.db')).size > 0, 'Database missing');
    assert.ok(fs.statSync(path.join(root, 'uploads')).isDirectory(), 'Uploads missing');
    const health = await fetch('http://127.0.0.1:4000/api/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    const discovery = await fetch('http://127.0.0.1:4000/api/discover');
    assert.equal(discovery.status, 200);
    const info = await discovery.json();
    assert.equal(info.mode, 'nas');
    assert.equal(info.capabilities.data, true);
    assert.equal(info.capabilities.storage, true);
    const library = await fetch('http://127.0.0.1:4000/api/rolls');
    assert.equal(library.status, 401);
    console.log('Library mount, database, discovery and anonymous access checks passed.');
}

check().catch(error => { console.error(error.message); process.exitCode = 1; });
