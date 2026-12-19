const invalid = field => Object.assign(new Error('Invalid ' + field), { status: 400 });

function parseStamp(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value.trim());
  if (!m) return null;
  const day = new Date(m[1] + 'T00:00:00Z');
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== m[1]) return null;
  const time = m[2] ? m[2] + ':' + (m[3] || '00') : null;
  if (time && !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)) return null;
  const offset = m[5] === 'Z' ? '+00:00' : m[5] || null;
  if (offset && !validOffset(offset)) return null;
  return { date: m[1], time, offset, subseconds: m[4] || null, precision: !time ? 'date' : m[3] ? 'second' : 'minute' };
}

function resolveCaptureTime(photo) {
  const split = parseStamp(photo.date_taken);
  const stamp = parseStamp(photo.taken_at);
  const date = split?.date || stamp?.date || null;
  const clock = photo.time_taken && parseStamp('2000-01-01T' + photo.time_taken);
  const synthetic = photo.source_type !== 'digital' && split && photo.taken_at === split.date + 'T12:00:00';
  const legacy = stamp?.date === date && !synthetic ? stamp : null;
  const time = date ? clock?.time || split?.time || legacy?.time || null : null;
  const matching = [clock, split, legacy].filter(v => time && v?.time === time);
  const precision = matching[0]?.precision || (date ? 'date' : null);
  return { date, time, precision,
    offset: time ? photo.capture_offset ?? matching.find(v => v.offset)?.offset ?? null : null,
    subseconds: precision === 'second' ? photo.capture_subseconds ?? matching.find(v => v.subseconds)?.subseconds ?? null : null
  };
}

function captureDateSql(alias) {
  const day = col => `CASE WHEN date(substr(${col},1,10),'+0 days') = substr(${col},1,10) THEN substr(${col},1,10) END`;
  return `COALESCE(${day(alias + '.date_taken')},${day(alias + '.taken_at')})`;
}

function captureTimeSql(a) {
  const clock = text => `CASE WHEN substr(${text},1,5) GLOB '[0-2][0-9]:[0-5][0-9]' AND substr(${text},1,2) <= '23'
    THEN substr(${text},1,5) || CASE WHEN substr(${text},6,3) GLOB ':[0-5][0-9]' THEN substr(${text},6,3) ELSE ':00' END END`;
  const embedded = col => `CASE WHEN substr(${col},11,1) IN ('T',' ') THEN ${clock('substr(' + col + ',12)')} END`;
  return `CASE WHEN ${captureDateSql(a)} IS NOT NULL THEN COALESCE(
    ${clock(a + '.time_taken')}, CASE WHEN substr(${a}.date_taken,1,10) = ${captureDateSql(a)} THEN ${embedded(a + '.date_taken')} END,
    CASE WHEN substr(${a}.taken_at,1,10) = ${captureDateSql(a)} AND
      (${a}.source_type = 'digital' OR NULLIF(${a}.date_taken,'') IS NULL OR ${a}.taken_at <> substr(${a}.date_taken,1,10) || 'T12:00:00')
      THEN ${embedded(a + '.taken_at')} END) END`;
}

function captureFractionSql(a) {
  const legacyFraction = (column, clockStart) => {
    const digits = `substr(${column}, ${clockStart + 9})`;
    const sameDay = clockStart === 1 ? '' : `substr(${column},1,10) = effective_date_taken AND `;
    return `CASE WHEN ${sameDay}substr(${column},${clockStart},9) = effective_time_taken || '.'
      THEN substr(${digits},1,length(${digits}) - length(ltrim(${digits},'0123456789'))) END`;
  };
  return `CASE WHEN effective_time_taken IS NOT NULL THEN rtrim(COALESCE(
    ${a}.capture_subseconds, ${legacyFraction(a + '.time_taken', 1)},
    ${legacyFraction(a + '.date_taken', 12)}, ${legacyFraction(a + '.taken_at', 12)}, ''), '0') END`;
}

function validOffset(value) {
  return typeof value === 'string' && /^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(value);
}

function captureTimePatch(body, current = {}) {
  const fields = ['taken_at', 'date_taken', 'time_taken', 'capture_offset', 'capture_subseconds'];
  if (!fields.some(k => body[k] !== undefined)) return null;
  const previous = resolveCaptureTime(current);
  let { date, time, offset, subseconds, precision } = previous;
  const read = (value, field) => {
    if (value === '' || value === null) return {};
    const parsed = parseStamp(value);
    if (!parsed) throw invalid(field);
    return parsed;
  };
  if (body.taken_at !== undefined) {
    const stamp = read(body.taken_at, 'taken_at');
    date = stamp.date ?? null;
    time = stamp.time ?? null;
    precision = stamp.precision;
    offset = stamp.offset ?? null;
    subseconds = stamp.subseconds ?? null;
  }
  if (body.date_taken !== undefined) {
    const split = read(body.date_taken, 'date_taken');
    if (body.taken_at !== undefined && (split.date ?? null) !== date) throw invalid('conflicting capture dates');
    date = split.date ?? null;
    if (split.time) {
      if (body.taken_at !== undefined && split.time !== time) throw invalid('conflicting capture times');
      time = split.time;
      precision = split.precision;
      offset = split.offset;
      subseconds = split.subseconds;
    }
  }
  if (body.time_taken !== undefined) {
    const split = read(body.time_taken ? '2000-01-01T' + body.time_taken : body.time_taken, 'time_taken');
    if (body.taken_at !== undefined && (split.time ?? null) !== time) throw invalid('conflicting capture times');
    if (split.time !== time || split.subseconds) subseconds = split.subseconds ?? null;
    if (split.offset) offset = split.offset;
    time = split.time ?? null;
    precision = split.precision;
  }
  if (!date) {
    if (body.time_taken) throw invalid('time without a capture date');
    time = null;
  }
  if (body.capture_offset !== undefined) {
    offset = body.capture_offset === '' ? null : body.capture_offset;
    if (offset !== null && !validOffset(offset)) throw invalid('capture_offset');
  }
  if (body.capture_subseconds !== undefined) {
    subseconds = body.capture_subseconds === '' ? null : body.capture_subseconds;
    if (subseconds !== null && (typeof subseconds !== 'string' || !/^\d+$/.test(subseconds))) throw invalid('capture_subseconds');
  }
  if (!time && (body.capture_offset || body.capture_subseconds)) throw invalid('capture precision without a time');
  if (body.capture_subseconds && precision !== 'second') throw invalid('subseconds without capture seconds');
  const storedTime = precision === 'minute' && time ? time.slice(0, 5) : time;
  return { date_taken: date, time_taken: storedTime, taken_at: time ? date + 'T' + time : date,
    capture_offset: time ? offset : null, capture_subseconds: time && precision === 'second' ? subseconds : null };
}

function validateRollDate(date, roll) {
  if (date && ((roll.start_date && date < roll.start_date.slice(0, 10)) ||
      (roll.end_date && date > roll.end_date.slice(0, 10)))) {
    throw Object.assign(new Error('Capture date outside roll date range'), { status: 400 });
  }
}

module.exports = { parseStamp, resolveCaptureTime, captureDateSql, captureTimeSql, captureFractionSql, captureTimePatch, validateRollDate };
