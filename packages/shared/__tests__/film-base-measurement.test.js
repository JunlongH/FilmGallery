const { RenderCore } = require('../render/RenderCore');

const mask = [212, 140, 85, 255];
const pixels = (...colors) => Uint8Array.from(colors.flat());
const measuredWithCurve = {
  inverted: true, filmCurveEnabled: true, filmCurveProfile: 'default',
  filmCurveGammaR: 0.58, filmCurveGammaG: 0.68, filmCurveGammaB: 0.81,
  filmCurveToe: 0.1, filmCurveShoulder: 0.12,
};

test.each([false, true])('measures the film base after the profile and before inversion, linear-light %s', linearDomainInversion => {
  const params = { ...measuredWithCurve, linearDomainInversion };
  const input = pixels(mask, mask, mask);
  const measured = new RenderCore(params).measureFilmBase(input);
  for (const baseMode of ['linear', 'log']) {
    const core = new RenderCore({ ...params, ...JSON.parse(JSON.stringify(measured)), baseMode });
    const result = core.processPixelFloat(...mask.slice(0, 3).map(v => v / 255));
    expect(result.map(v => Math.round(v * 255))).toEqual([0, 0, 0]);
    expect(core.measureFilmBase(input)).toEqual(measured);
  }
});

test('ordinary unprofiled manual picks retain the original gains and log densities', () => {
  const measured = new RenderCore().measureFilmBase(pixels(mask));
  for (const [i, suffix] of ['Red', 'Green', 'Blue'].entries()) {
    expect(measured['base' + suffix]).toBeCloseTo(255 / mask[i], 12);
    expect(measured['baseDensity' + suffix[0]]).toBeCloseTo(-Math.log10(mask[i] / 255), 12);
  }
});

test('auto detection resists isolated bright pixels, clipped white, and rotated blank areas', () => {
  const incoming = [
    ...Array(700).fill([70, 50, 30, 255]), ...Array(299).fill(mask), [251, 249, 252, 255],
    ...Array(150).fill([255, 255, 255, 255]), ...Array(60).fill([253, 254, 250, 255]),
    ...Array(20).fill([254, 245, 252, 0]),
  ];
  const core = new RenderCore(measuredWithCurve);
  const auto = core.measureFilmBase(pixels(...incoming), { automatic: true });
  const manual = core.measureFilmBase(pixels(mask));
  for (const key of Object.keys(manual)) expect(auto[key]).toBeCloseTo(manual[key], 10);
  for (const blank of [[0, 0, 0, 255], [1, 1, 1, 255], [50, 7, 70, 255], [255, 255, 255, 0], [212, 140, 85, 127]]) {
    expect(core.measureFilmBase(pixels(blank))).toBeNull();
    expect(core.measureFilmBase(pixels(blank), { automatic: true })).toBeNull();
  }
});

test('near-white black-and-white film base remains a valid reference', () => {
  const core = new RenderCore();
  const gray = v => [v, v, v, 255];
  const measured = core.measureFilmBase(pixels(gray(251), gray(150), gray(150), gray(80)), { automatic: true });
  expect(measured).toEqual(core.measureFilmBase(pixels(gray(251))));
  const corrected = new RenderCore({ inverted: true, baseMode: 'linear', ...measured });
  const output = corrected.processPixelFloat(150 / 255, 150 / 255, 150 / 255);
  expect(output.map(v => Math.round(v * 255))).toEqual([103, 103, 103]);
});

test('a bright blue subject cannot be the base when a much larger area transmits more red light', () => {
  const blue = [82, 124, 173, 255], redder = [89, 76, 83, 255];
  const data = pixels(...Array(250).fill(blue), ...Array(700).fill(redder), ...Array(50).fill([255, 255, 255, 255]));
  const core = new RenderCore({ inverted: true, baseMode: 'log', baseDensityR: 0.1 });
  expect(core.measureFilmBase(data, { automatic: true })).toBeNull();
  expect(core.params.baseDensityR).toBe(0.1);
  expect(core.measureFilmBase(pixels(blue))).not.toBeNull();
});

test('the reference protects independent channel highlights that the brightest luma band misses', () => {
  const highBlue = [150, 125, 110, 255];
  const data = pixels(...Array(850).fill([100, 90, 70, 255]), ...Array(120).fill(mask), ...Array(30).fill(highBlue));
  const core = new RenderCore();
  const correction = core.measureFilmBase(data, { automatic: true });
  expect(correction.baseRed).toBeCloseTo(255 / mask[0], 12);
  expect(correction.baseBlue).toBeCloseTo(255 / highBlue[2], 12);
});

test('auto calibration retains the brighter tail of a textured base instead of clipping it to black', () => {
  const core = new RenderCore();
  const lighter = [216, 144, 89, 255];
  const sample = pixels(...Array(160).fill(mask), ...Array(40).fill(lighter));
  const measured = core.measureFilmBase(sample, { automatic: true });
  expect(measured).toEqual(core.measureFilmBase(pixels(lighter)));
  const corrected = new RenderCore({ inverted: true, baseMode: 'log', ...measured });
  expect(corrected.processPixelFloat(...mask.slice(0, 3).map(v => v / 255)).every(v => v > 0)).toBe(true);
});
