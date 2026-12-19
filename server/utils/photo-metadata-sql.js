const { captureDateSql, captureTimeSql } = require('./capture-time');

const film = "p.source_type IS NOT 'digital'";
const digital = "p.source_type IS 'digital'";

function label(column) {
  return `CASE WHEN TRIM(${column}) NOT IN ('', '-', '--', '—') THEN TRIM(${column}) END`;
}

function equipmentName(alias) {
  return `COALESCE(${label(alias + '.name')}, NULLIF(TRIM(COALESCE(${alias}.brand, '') || ' ' || COALESCE(${alias}.model, '')), ''))`;
}

const photoCamera = label('p.camera');
const photoLens = label('p.lens');
const sourceCamera = "NULLIF(TRIM(COALESCE(p.source_make, '') || ' ' || COALESCE(p.source_model, '')), '')";
const selectedCamera = equipmentName('meta_camera');
const selectedLens = equipmentName('meta_lens');
const fixedLens = `CASE WHEN meta_camera.has_fixed_lens = 1 THEN TRIM(${selectedCamera}
  || CASE WHEN meta_camera.fixed_lens_focal_length IS NOT NULL THEN ' ' || printf('%g', meta_camera.fixed_lens_focal_length) || 'mm' ELSE '' END
  || CASE WHEN meta_camera.fixed_lens_max_aperture IS NOT NULL THEN ' f/' || printf('%g', meta_camera.fixed_lens_max_aperture) ELSE '' END) END`;

const METADATA_JOINS = `
  LEFT JOIN equip_cameras meta_camera ON meta_camera.id = CASE WHEN COALESCE(p.camera_unknown, 0) = 0
    THEN COALESCE(p.camera_equip_id, CASE WHEN ${film} AND ${photoCamera} IS NULL THEN r.camera_equip_id END) END
  LEFT JOIN equip_lenses meta_lens ON meta_lens.id = CASE WHEN COALESCE(p.lens_unknown, 0) = 0
    THEN COALESCE(p.lens_equip_id, CASE WHEN ${film} AND ${photoLens} IS NULL
      AND COALESCE(meta_camera.has_fixed_lens, 0) = 0 THEN r.lens_equip_id END) END`;

function resolveField(unknownColumn, candidates) {
  const mode = `COALESCE(${unknownColumn}, 0) <> 0`;
  return {
    value: `CASE WHEN ${mode} THEN NULL ELSE COALESCE(${candidates.map(([value]) => value).join(', ')}) END`,
    source: `CASE WHEN ${mode} THEN 'unknown' ${candidates.map(([value, source]) => `WHEN (${value}) IS NOT NULL THEN ${source}`).join(' ')} END`
  };
}

const gearSource = field => `CASE WHEN p.${field}_equip_id IS NULL THEN 'roll_equipment' ELSE 'photo_equipment' END`;
const camera = resolveField('p.camera_unknown', [
  [selectedCamera, gearSource('camera')], [photoCamera, "'photo_text'"],
  [`CASE WHEN ${digital} THEN ${sourceCamera} END`, "'source_exif'"],
  [`CASE WHEN ${film} THEN ${label('r.camera')} END`, "'roll_text'"]
]);
const lens = resolveField('p.lens_unknown', [
  [selectedLens, gearSource('lens')], [photoLens, "'photo_text'"],
  [`CASE WHEN ${digital} THEN ${label('p.source_lens')} END`, "'source_exif'"],
  [fixedLens, "'fixed_lens'"], [`CASE WHEN ${film} THEN ${label('r.lens')} END`, "'roll_text'"]
]);
const photographer = resolveField('p.photographer_unknown', [
  [label('p.photographer'), "'photo_text'"], [`CASE WHEN ${digital} THEN ${label('p.source_artist')} END`, "'source_exif'"],
  [`CASE WHEN ${film} THEN ${label('r.photographer')} END`, "'roll_text'"]
]);

const METADATA_COLUMNS = `
  ${camera.value} AS effective_camera, ${lens.value} AS effective_lens, ${photographer.value} AS effective_photographer,
  meta_camera.id AS effective_camera_equip_id, meta_lens.id AS effective_lens_equip_id,
  ${camera.source} AS camera_metadata_source, ${lens.source} AS lens_metadata_source, ${photographer.source} AS photographer_metadata_source,
  ${captureDateSql('p')} AS effective_date_taken, ${captureTimeSql('p')} AS effective_time_taken`;

function countMetadata(field, where, alias = 'value', limit = '') {
  const expression = { camera: camera.value, lens: lens.value, photographer: photographer.value }[field];
  return `SELECT ${expression} AS ${alias}, COUNT(*) AS count FROM photos p LEFT JOIN rolls r ON r.id = p.roll_id
    ${METADATA_JOINS} WHERE ${where} AND (${expression}) IS NOT NULL GROUP BY 1 ORDER BY count DESC, 1 ASC ${limit}`;
}

function photoForClient(row) {
  if (!row || row.effective_camera === undefined) return row;
  return {
    ...row,
    raw_camera: row.camera, raw_lens: row.lens, raw_photographer: row.photographer,
    raw_camera_equip_id: row.camera_equip_id, raw_lens_equip_id: row.lens_equip_id,
    camera: row.effective_camera, lens: row.effective_lens, photographer: row.effective_photographer,
    camera_equip_id: row.effective_camera_equip_id, lens_equip_id: row.effective_lens_equip_id
  };
}

module.exports = { photoForClient, fixedLens, METADATA_JOINS, METADATA_COLUMNS, camera, lens, photographer, countMetadata };
