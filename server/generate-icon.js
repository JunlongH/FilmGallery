const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

const root = path.resolve(__dirname, '..');
const phoneRes = 'mobile/android/app/src/main/res';
const appleCatalog = 'watch-app/ios/WatchApp/Images.xcassets/AppIcon.appiconset';
const sizes = [16, 32, 48, 64, 128, 256, 512];
const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

async function save(name, data) {
  const destination = path.join(root, name);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, data);
}

function raster(source, size) {
  return sharp(Buffer.from(source), { density: Math.max(72, 72 * size / 128) }).resize(size, size);
}

function makeIco(frames) {
  const directory = Buffer.alloc(6 + frames.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(frames.length, 4);
  let offset = directory.length;
  for (const [index, { size, data }] of frames.entries()) {
    const entry = 6 + 16 * index;
    directory[entry] = directory[entry + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(data.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  }
  return Buffer.concat([directory, ...frames.map(frame => frame.data)]);
}

async function generate() {
  const master = await fs.readFile(path.join(root, 'assets/logo.svg'), 'utf8');
  const background = '#DFE7ED';
  const view = 'xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"';
  const adaptiveScale = 'translate(64 64) scale(.66) translate(-64 -64)';
  const noTile = 'rect[fill="#DFE7ED"] { fill: none; }';
  const singleInk = 'path[fill="#224878"] { fill: white; } path[fill="#FFF0CA"] { fill: black; } path[stroke="#778B99"] { stroke: none; } path[stroke="#CBAE7E"] { stroke: white; }';
  const adaptive = `<svg ${view}><style>${noTile}</style><g transform="${adaptiveScale}">${master}</g></svg>`;
  const monochrome = `<svg ${view}><style>${noTile} ${singleInk}</style><defs><mask id="ink" maskUnits="userSpaceOnUse" x="0" y="0" width="128" height="128"><g transform="${adaptiveScale}">${master}</g></mask></defs><rect width="128" height="128" fill="white" mask="url(#ink)"/></svg>`;
  const round = `<svg ${view}><defs><clipPath id="launcher-circle"><circle cx="64" cy="64" r="64"/></clipPath></defs><g clip-path="url(#launcher-circle)">${master}</g></svg>`;
  await save('client/src/logo.svg', master);
  const opaque = await raster(master, 1024).flatten({ background }).png().toBuffer();
  await save('assets/icon.png', await raster(master, 1024).png().toBuffer());
  await save('assets/tray.png', await raster(master, 24).png().toBuffer());
  await save('build/icon.png', await raster(master, 512).png().toBuffer());

  const windowsFrames = [];
  for (const size of sizes) {
    const data = await raster(master, size).png().toBuffer();
    await save('assets/icons/' + size + 'x' + size + '.png', data);
    if (size <= 256) windowsFrames.push({ size, data });
  }
  await save('assets/icon.ico', makeIco(windowsFrames));
  await save('mobile/assets/logo.svg', master);
  await save('mobile/assets/icon.png', opaque);
  await save(appleCatalog + '/AppIcon.png', opaque);
  await save('mobile/assets/favicon.png', await raster(master, 32).png().toBuffer());
  await save('mobile/assets/splash.png', await raster(adaptive, 1024).png().toBuffer());
  await save('mobile/assets/adaptive-icon.png', await raster(adaptive, 1024).png().toBuffer());
  await save('mobile/assets/monochrome-icon.png', await raster(monochrome, 1024).png().toBuffer());

  for (const [density, scale] of Object.entries(densities)) {
    const mipmap = phoneRes + '/mipmap-' + density + '/';
    for (const [name, source, dp] of [
      ['ic_launcher', master, 48], ['ic_launcher_round', round, 48],
      ['ic_launcher_foreground', adaptive, 108], ['ic_launcher_monochrome', monochrome, 108],
    ]) {
      await save(mipmap + name + '.webp', await raster(source, dp * scale).webp({ lossless: true }).toBuffer());
    }
    await save(phoneRes + '/drawable-' + density + '/splashscreen_logo.png',
      await raster(adaptive, 288 * scale).png().toBuffer());
  }
}

generate().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
