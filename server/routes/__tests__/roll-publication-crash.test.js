const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('published files survive a crash before commit and later imports skip occupied directories', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fg-roll-publish-crash-'));
  const rolls = path.join(root, 'uploads', 'rolls');
  const fixture = path.join(__dirname, 'fixtures', 'roll-publication-child.js');
  const env = { ...process.env, SERVER_MODE: 'nas', DATA_ROOT: root, LOCAL_TMP_ROOT: root, DB_PATH: path.join(root, 'film.db'), ALLOWED_BROWSE_PATHS: root };
  try {
    const occupied = path.join(rolls, '1', 'full', '1_01.jpg');
    await fs.mkdir(path.dirname(occupied), { recursive: true });
    await fs.writeFile(occupied, 'pre-existing scan');
    const crash = spawnSync(process.execPath, [fixture, 'crash'], { env, encoding: 'utf8', timeout: 30000 });
    if (crash.status !== 72) throw new Error(`crash fixture exited ${crash.status}: ${crash.stderr}\n${crash.stdout}`);
    const published = /^PUBLISHED=(.+)$/m.exec(crash.stdout)?.[1].trim();
    expect(published).toBeTruthy();
    expect(path.basename(published)).not.toBe('1');
    const files = async dir => {
      const result = [];
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) result.push(...await files(child));
        else result.push([path.relative(dir, child), await fs.readFile(child)]);
      }
      return result;
    };
    const before = await files(published);
    expect(before.length).toBeGreaterThan(0);
    const resumed = spawnSync(process.execPath, [fixture, 'resume'], { env, encoding: 'utf8', timeout: 30000 });
    if (resumed.status !== 0) throw new Error(`resume fixture exited ${resumed.status}: ${resumed.stderr}\n${resumed.stdout}`);
    const created = JSON.parse(/^CREATED=(.+)$/m.exec(resumed.stdout)[1]);
    expect(String(created.id)).not.toBe('1');
    expect(String(created.id)).not.toBe(path.basename(published));
    expect(await fs.readFile(occupied, 'utf8')).toBe('pre-existing scan');
    expect(await files(published)).toEqual(before);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
