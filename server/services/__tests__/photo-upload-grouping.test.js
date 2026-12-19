jest.mock('../../utils/db-helpers', () => ({}));
const { groupFilesByBaseName, sortGroups } = require('../photo-upload-service');

test('groups one original and one thumbnail independent of arrival order', () => {
  const thumb = { originalName: 'frame-thumb.jpg' };
  const main = { originalName: 'frame.tif' };
  const groups = sortGroups(groupFilesByBaseName([thumb, main]));
  expect(groups).toEqual([{ main, thumb }]);
});

test.each([
  [['frame.jpg', 'frame.jpg']],
  [['frame.jpg', 'frame.png']],
  [['frame_thumb.jpg', 'frame-thumb.png']],
])('rejects duplicate file role %j', names => {
  expect(() => groupFilesByBaseName(names.map(originalName => ({ originalName })))).toThrow(/Ambiguous image names/);
  try { groupFilesByBaseName(names.map(originalName => ({ originalName }))); }
  catch (error) { expect(error.status).toBe(400); }
});
