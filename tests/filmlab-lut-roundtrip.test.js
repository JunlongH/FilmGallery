const { RenderCore, serializeCube, parseCubeLUT, buildCombinedLUT } = require('../packages/shared');
const { sampleLUT3DFloat } = require('../packages/shared/render/sample-lut');
const { prepareGpuRecipe } = require('../electron-gpu/prepare-recipe');

function lattice(size, transform, intensity) {
  const data = [];
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        data.push(...transform(r / (size - 1), g / (size - 1), b / (size - 1)));
      }
    }
  }
  return { size, data: Float32Array.from(data), intensity };
}

const first = lattice(3, (r, g, b) => [1 - g, b, r], 0.7);
const second = lattice(5, (r, g, b) => [b * b, r, g * g], 0.55);

test('different-size LUTs compose in slot order at every baked node', () => {
  const result = buildCombinedLUT(first, second);
  expect(result.size).toBe(5);
  for (let i = 0; i < result.size ** 3; i++) {
    const rgb = [i % 5 / 4, Math.floor(i / 5) % 5 / 4, Math.floor(i / 25) / 4];
    const afterFirst = sampleLUT3DFloat(...rgb, first, first.intensity);
    const expected = sampleLUT3DFloat(...afterFirst, second, second.intensity);
    expected.forEach((v, c) => expect(result.data[3 * i + c]).toBeCloseTo(v, 6));
  }
});

test.each([33, 65])('%i³ CUBE export reimports with noninteger byte positions intact', size => {
  const core = new RenderCore({ exposure: 12, saturation: -15, lut1: first, lut2: second });
  const lut = parseCubeLUT(serializeCube(core, size));
  for (const indices of [[0, 0, 0], [2, 1, 3], [5, 5, 5], [size - 1, 4, 17], [size - 1, size - 1, size - 1]]) {
    const rgb = indices.map(i => i / (size - 1));
    const expected = core.processPixelFloat(...rgb);
    const actual = sampleLUT3DFloat(...rgb, lut);
    for (let c = 0; c < 3; c++) expect(actual[c]).toBeCloseTo(expected[c], 5);
  }
});

test('GPU recipe compilation respects zero intensity, explicit profile values and older textures', () => {
  const recipe = prepareGpuRecipe({
    lut1: first, lut1Intensity: 0, lut2: second, lut2Intensity: 1,
    filmCurveEnabled: true, filmCurveProfile: 'default', filmCurveToe: 0,
    curves: {}, sourceType: 'positive', inverted: true,
  });
  expect(recipe.inverted).toBe(false);
  expect(recipe.filmCurveToe).toBe(0);
  expect(recipe.lut3d.data).toBe(second.data);
  expect(recipe.toneCurveLutFloat).toHaveLength(4096);
  expect(recipe.toneCurveLut).toHaveLength(1024);
  expect(prepareGpuRecipe(recipe).toneCurveLutFloat).toBe(recipe.toneCurveLutFloat);
});
