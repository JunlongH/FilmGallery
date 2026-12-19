// Album responses from older servers can contain only the original capture fields.
// Keep the camera's calendar day and wall clock even when the stamp has an offset.
function legacyDay(stamp) {
  const day = typeof stamp === 'string' && stamp.match(/^(\d{4}-\d\d-\d\d)(?:$|[ T])/);
  if (!day) return null;
  const parsed = new Date(day[1] + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(day[1]) ? day[1] : null;
}

function getAlbumCaptureDate(photo) {
  if (photo.effective_date_taken !== undefined) return photo.effective_date_taken || null;
  return legacyDay(photo.date_taken) || legacyDay(photo.taken_at);
}

function embeddedClock(stamp, day) {
  if (typeof stamp === 'string' && stamp.startsWith(day) && /^[T ]/.test(stamp.slice(10))) {
    return stamp.slice(11);
  }
  return null;
}

function parseClock(value) {
  const match = typeof value === 'string' && value.match(/^((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?(?:Z|[+-]\d\d:\d\d)?$/);
  if (!match) return null;
  return { second: match[1] + ':' + (match[2] || '00'), fraction: match[3] };
}

function captureClock(photo, day) {
  if (!day || photo.effective_time_taken === null) return null;
  const syntheticNoon = photo.source_type !== 'digital' && photo.date_taken === day && photo.taken_at === day + 'T12:00:00';
  const clocks = [
    parseClock(photo.time_taken),
    parseClock(embeddedClock(photo.date_taken, day)),
    syntheticNoon ? null : parseClock(embeddedClock(photo.taken_at, day)),
  ];
  const clock = photo.effective_time_taken === undefined ? clocks.find(Boolean) : parseClock(photo.effective_time_taken);
  if (!clock) return null;
  const fraction = photo.capture_subseconds ?? clock.fraction
    ?? clocks.find(value => value?.second === clock.second && value.fraction)?.fraction;
  const digits = String(fraction ?? '').replace(/0+$/, '');
  return clock.second + (digits ? '.' + digits : '');
}

function compareKnown(a, b, sign) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -sign : sign;
}

function orderAlbumPhotosByDate(photos, direction = 'desc') {
  const sign = direction === 'asc' ? 1 : -1;
  const rows = photos.map(photo => {
    const day = getAlbumCaptureDate(photo);
    return { photo, day, clock: captureClock(photo, day) };
  });
  rows.sort((a, b) => compareKnown(a.day, b.day, sign)
    || compareKnown(a.clock, b.clock, sign)
    || sign * (a.photo.id - b.photo.id));
  return rows.map(row => row.photo);
}

module.exports = { getAlbumCaptureDate, orderAlbumPhotosByDate };
