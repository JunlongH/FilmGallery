/**
 * Digital Thumb Regeneration (one-time)
 *
 * Early digital imports generated 240px/q40 thumbnails without EXIF
 * auto-orientation. Current spec is 400px/q80 with orientation baked in.
 * This one-time startup task re-renders the display JPEG and thumbnail
 * for existing digital photos: from the original (non-RAW, with
 * auto-orient) when available, otherwise thumbnail-only from the
 * existing display JPEG. A marker file prevents re-running.
 */

const path = require('path');
const fs = require('fs');
const { rebuildImportedDerivatives } = require('./digital-develop-service');
const { allAsync } = require('../utils/db-helpers');
const { DIGITAL_DIR, isRawFilename } = require('./digital-file-service');

const MARKER = path.join(DIGITAL_DIR, '.thumb-regen-400q80.done');

async function regenDigitalThumbs() {
  try {
    if (fs.existsSync(MARKER)) return;

    const photos = await allAsync(
      `SELECT id, original_rel_path, positive_rel_path, full_rel_path, positive_thumb_rel_path, thumb_rel_path, original_filename, develop_params_json
       FROM photos WHERE source_type = 'digital' AND deleted_at IS NULL AND develop_params_json IS NULL
         AND COALESCE(thumb_rel_path, '') NOT LIKE 'digital/%-develop-thumb.jpg'`,
    );
    console.log(`[DigitalThumbRegen] Regenerating derivatives for ${photos.length} digital photo(s)…`);

    let rebuilt = 0;
    let skipped = 0;
    let failures = 0;
    for (const photo of photos) {
      try {
        const raw = isRawFilename(photo.original_filename || photo.original_rel_path);
        if (await rebuildImportedDerivatives(photo, raw)) rebuilt++;
        else skipped++;
      } catch (error) {
        if (error.status === 409) skipped++;
        else {
          failures++;
          console.warn(`[DigitalThumbRegen] photo ${photo.id}:`, error.message);
        }
      }
    }
    if (!failures) {
      await fs.promises.mkdir(DIGITAL_DIR, { recursive: true });
      await fs.promises.writeFile(MARKER, new Date().toISOString() + '\n');
    }
    console.log(`[DigitalThumbRegen] Done — rebuilt ${rebuilt}, skipped ${skipped}, failed ${failures}.`);
  } catch (e) {
    console.warn('[DigitalThumbRegen] failed:', e.message);
  }
}

function scheduleDigitalThumbRegen(delayMs = 8000) {
  const t = setTimeout(() => { regenDigitalThumbs(); }, delayMs);
  if (typeof t.unref === 'function') t.unref();
}

module.exports = { regenDigitalThumbs, scheduleDigitalThumbRegen };
