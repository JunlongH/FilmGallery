const { getAlbumCaptureDate, orderAlbumPhotosByDate } = require('../albumPhotoOrder');

test('date views leave manual order intact and keep missing dates and clocks last in both directions', () => {
  const photos = Object.freeze([
    { id: 3, date_taken: '2025-04-01', time_taken: '16:10' },
    { id: 8, created_at: '2026-01-02' },
    { id: 4, date_taken: '2025-04-01', time_taken: '16:10:00' },
    { id: 2, date_taken: '2025-04-01' },
    { id: 7, taken_at: '2025-03-31T23:59:59-05:00' },
    { id: 5, date_taken: '2025-04-01 16:10:00.8' },
    { id: 6, date_taken: '2025-04-01', time_taken: '16:10:00', capture_subseconds: '09' },
  ]);
  const ids = rows => rows.map(row => row.id);
  expect(ids(orderAlbumPhotosByDate(photos))).toEqual([5, 6, 4, 3, 2, 7, 8]);
  expect(ids(orderAlbumPhotosByDate(photos, 'asc'))).toEqual([7, 3, 4, 6, 5, 2, 8]);
  expect(ids(photos)).toEqual([3, 8, 4, 2, 7, 5, 6]);
});

test('trusts effective capture fields, including explicit unknowns, and reads older NAS timestamps', () => {
  const photos = [
    { id: 1, effective_date_taken: null, date_taken: '2026-11-29' },
    { id: 2, effective_date_taken: '2025-05-01', effective_time_taken: null, time_taken: '23:59:59' },
    { id: 3, date_taken: '2025-02-30', taken_at: '2025-05-01 12:01:00+08:00' },
    { id: 4, effective_date_taken: '2025-05-01', effective_time_taken: '12:02:00', date_taken: '2024-01-01' },
  ];
  expect(photos.map(getAlbumCaptureDate)).toEqual([null, '2025-05-01', '2025-05-01', '2025-05-01']);
  expect(orderAlbumPhotosByDate(photos).map(p => p.id)).toEqual([4, 3, 2, 1]);
});

test.each([undefined, '09:00:00'])('reads burst fractions from an older stamp matching the selected clock (%s)', effective_time_taken => {
  const base = { date_taken: '2025-05-01', time_taken: '09:00:00', effective_time_taken };
  const photos = [
    { ...base, id: 3, taken_at: '2025-05-01T09:00:00.100' },
    { ...base, id: 1, taken_at: '2025-05-01T09:00:00.900' },
    { ...base, id: 4, taken_at: '2025-05-01T08:00:00.999' },
    { ...base, id: 2, taken_at: '2025-04-30T09:00:00.999' },
  ];
  expect(orderAlbumPhotosByDate(photos).map(p => p.id)).toEqual([1, 3, 4, 2]);
});
