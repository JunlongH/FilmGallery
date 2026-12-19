const fs = require('node:fs');
const path = require('node:path');

function colorDng() {
  // Existing uncompressed 96x64 RGGB fixture. Keep its camera/DNG tags;
  // replace only the single CFA strip with three differently coloured swatches.
  const file = fs.readFileSync(path.join(__dirname, 'filmlab-preview.dng'));
  const ifd = file.readUInt32LE(4);
  let strip;
  for (let i = 0; i < file.readUInt16LE(ifd); i++) {
    const tag = ifd + 2 + 12 * i;
    if (file.readUInt16LE(tag) === 273) strip = file.readUInt32LE(tag + 8);
  }
  if (strip + 96 * 64 * 2 !== file.length) throw new Error('Unexpected Bayer strip dimensions');
  const colors = [[26000, 23000, 20000], [19000, 27000, 18000], [18000, 26000, 30000]];
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 96; x++) {
      const value = colors[Math.floor(x / 32)][(x % 2) + (y % 2)];
      file.writeUInt16LE(value, strip + 2 * (96 * y + x));
    }
  }
  return file;
}

module.exports = { colorDng };
