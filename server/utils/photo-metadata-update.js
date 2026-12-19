const { captureTimePatch, validateRollDate } = require('./capture-time');
const { isValidLatLng } = require('@filmgallery/shared/mapUtils');

const badRequest = message => Object.assign(new Error(message), { status: 400 });

async function photoMetadataPatch(body, row, get) {
  const patch = captureTimePatch(body, row) || {};
  if (row.roll_id && row.source_type !== 'digital') validateRollDate(patch.date_taken, row);
  if (body.latitude !== undefined || body.longitude !== undefined) {
    const lat = body.latitude === undefined ? row.latitude : body.latitude;
    const lng = body.longitude === undefined ? row.longitude : body.longitude;
    if (!isValidLatLng(lat ?? null, lng ?? null)) throw badRequest('Invalid latitude/longitude pair');
    patch.latitude = lat ?? null;
    patch.longitude = lng ?? null;
  }
  if (body.altitude !== undefined) {
    if (body.altitude !== null && !Number.isFinite(body.altitude)) throw badRequest('Invalid altitude');
    patch.altitude = body.altitude;
  }
  for (const field of ['camera', 'lens', 'photographer']) {
    const mode = body[field + '_mode'];
    const idKey = field === 'photographer' ? null : field + '_equip_id';
    const rawId = idKey ? body[idKey] : undefined;
    const rawText = body[field];
    if (mode === undefined && rawId === undefined && rawText === undefined) continue;
    if (mode !== undefined && !['inherit', 'set', 'unknown'].includes(mode)) throw badRequest('Invalid ' + field + ' mode');
    if (rawText != null && typeof rawText !== 'string') throw badRequest('Invalid ' + field);
    const label = rawText?.trim() || null;
    const id = rawId == null || rawId === '' ? null : Number(rawId);
    if (id !== null && (!['string','number'].includes(typeof rawId) || !/^\d+$/.test(rawId) || !Number.isSafeInteger(id) || id <= 0)) throw badRequest('Invalid ' + idKey);
    if (mode === 'inherit' || mode === 'unknown') {
      if (label || id !== null) throw badRequest('Conflicting ' + field + ' override');
      patch[field] = null;
      if (idKey) patch[idKey] = null;
    } else {
      if (mode === 'set' && !label && !id) throw badRequest('Missing ' + field);
      if (rawText !== undefined) patch[field] = label;
      if (rawId !== undefined) {
        if (id !== null && id !== row[idKey]) {
          const table = field === 'camera' ? 'equip_cameras' : 'equip_lenses';
          const device = await get('SELECT name FROM ' + table + ' WHERE id=? AND deleted_at IS NULL', [id]);
          if (!device) throw badRequest('Unknown ' + field + ' equipment');
          if (!label) patch[field] = device.name;
        }
        patch[idKey] = id;
      } else if (idKey && label !== row[field]) {
        patch[idKey] = null;
      }
    }
    patch[field + '_unknown'] = Number(mode === 'unknown');
  }
  return patch;
}

module.exports = { photoMetadataPatch };
