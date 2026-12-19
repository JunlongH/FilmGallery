const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');

async function main() {
  await require('../../../utils/run-all-migrations').runAllMigrations();
  const db = require('../../../db');
  const { getAsync } = require('../../../utils/db-helpers');
  if (process.argv[2] === 'resume' && (await getAsync('SELECT COUNT(*) AS count FROM rolls')).count !== 0) {
    throw new Error('Uncommitted roll remained after crash');
  }
  if (process.argv[2] === 'crash') {
    const rename = fs.promises.rename;
    fs.promises.rename = async (source, dest) => {
      const result = await rename(source, dest);
      if (path.basename(source).startsWith('.roll-stage-') && /^\d+$/.test(path.basename(dest))) {
        process.stdout.write(`PUBLISHED=${dest}\n`, () => process.exit(72));
        await new Promise(() => {});
      }
      return result;
    };
  }
  const app = express().use('/api/uploads', require('../../uploads')).use('/api/rolls', require('../../rolls'));
  const image = await sharp({ create: { width: 12, height: 12, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const post = request(app).post('/api/rolls').field('title', 'test').attach('files', image, 'scan.jpg');
  let preview, secondImage;
  if (process.argv[2] === 'resume') {
    secondImage = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'blue' } }).jpeg().toBuffer();
    preview = await request(app).post('/api/uploads').attach('files', secondImage, 'second.jpg');
    assert.equal(preview.status, 200);
    post.field('tmpFiles', JSON.stringify(preview.body.files));
  }
  const response = await post;
  if (response.status !== 201) throw new Error(`create failed ${response.status}: ${JSON.stringify(response.body)}`);
  const row = await getAsync('SELECT id, folderName FROM rolls WHERE id=?', [response.body.roll.id]);
  if (preview) {
    assert.equal(response.body.files.length, 2);
    const { allAsync } = require('../../../utils/db-helpers');
    const photos = await allAsync('SELECT original_rel_path FROM photos WHERE roll_id=? ORDER BY frame_number', [row.id]);
    const originals = photos.map(photo => fs.readFileSync(path.join(process.env.DATA_ROOT, 'uploads', photo.original_rel_path)));
    assert.deepEqual(originals, [image, secondImage]);
    assert.equal(fs.existsSync(preview.body.files[0].tmpPath), false);
  }
  process.stdout.write(`CREATED=${JSON.stringify(row)}\n`);
  await new Promise(resolve => setTimeout(resolve, 100));
  await require('../../../utils/prepared-statements').finalizeAll();
  await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
