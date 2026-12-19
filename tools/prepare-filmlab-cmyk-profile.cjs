// Run from the checkout after installing server dependencies. Refresh this when
// Sharp/libvips changes its built-in CMYK fallback, then run filmlab-source-smoke.cjs.
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('../server/node_modules/sharp');

async function prepare() {
  const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } })
    .withIccProfile('cmyk').tiff().toBuffer();
  const input = (await sharp(image).metadata()).icc;
  const tags = [];
  for (let i = 0; i < input.readUInt32BE(128); i++) {
    const entry = 132 + i * 12;
    const name = input.toString('ascii', entry, entry + 4);
    if (['targ', 'DevD', 'CIED'].includes(name)) continue;
    tags.push({ name, start: input.readUInt32BE(entry + 4), size: input.readUInt32BE(entry + 8) });
  }
  const copyright = tags.find(tag => tag.name === 'cprt');
  if (!copyright || !input.toString('ascii', copyright.start, copyright.start + copyright.size).includes('public domain')) {
    throw new Error('Verify the licence of the new CMYK profile before redistributing it.');
  }
  // ICC allows multiple tags to share data; align payloads to four bytes.
  const offsets = new Map();
  let length = 132 + tags.length * 12;
  for (const tag of tags) {
    if (offsets.has(tag.start)) continue;
    offsets.set(tag.start, length);
    length += Math.ceil(tag.size / 4) * 4;
  }
  const output = Buffer.alloc(length);
  input.copy(output, 0, 0, 128);
  output.writeUInt32BE(length, 0);
  output.fill(0, 84, 100); // Unset optional profile ID after changing the tag directory.
  output.writeUInt32BE(tags.length, 128);
  tags.forEach((tag, i) => {
    const entry = 132 + i * 12;
    const offset = offsets.get(tag.start);
    output.write(tag.name, entry, 4, 'ascii');
    output.writeUInt32BE(offset, entry + 4);
    output.writeUInt32BE(tag.size, entry + 8);
    input.copy(output, offset, tag.start, tag.start + tag.size);
  });
  await fs.writeFile(path.join(__dirname, '../client/src/services/profiles/default-cmyk.icc'), output);
}

prepare().catch(error => { console.error(error); process.exitCode = 1; });
