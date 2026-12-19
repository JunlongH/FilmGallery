const { renderBuffer, RenderCore } = require('../packages/shared');

const recipes = {
  hsl: { hslParams: { red: { hue: 7, saturation: 18, luminance: 12 } } },
  split: { splitToning: { midtones: { saturation: 30, hue: 187 } } },
  film: { inverted: true, filmCurveEnabled: true, filmCurveProfile: 'default',
    filmCurveGamma: 1, filmCurveDMin: 0, filmCurveDMax: 3, filmCurveToe: 0, filmCurveShoulder: 0 },
  curve: { curves: { rgb: [{ x: 0, y: 0 }, { x: 128, y: 132 }, { x: 255, y: 255 }] } },
};

function render16(samples, params) {
  return renderBuffer(samples, {
    width: samples.length / 3, height: 1, channels: 3,
    is16bit: true, wantTiff16: true, params,
  });
}

describe.each(Object.entries(recipes))('%s on high-bit-depth sources', (name, params) => {
  test.each([['gray', 1, 1], ['skin-tone', 0.75, 0.63]])(
    'preserves 4096 distinct midtone steps on a %s ramp', (_, green, blue) => {
      const count = 4096;
      const input = new Uint16Array(count * 3);
      for (let i = 0; i < count; ++i) {
        const red = (0.25 + 0.45 * i / (count - 1)) * 65535;
        input.set([Math.round(red), Math.round(red * green), Math.round(red * blue)], i * 3);
      }
      const { tiff16 } = render16(input, params);
      const redLevels = new Set();
      for (let i = 0; i < count; ++i) redLevels.add(tiff16.readUInt16LE(i * 6));
      expect(redLevels.size).toBe(count);
    }
  );

  test('adjacent 16-bit inputs survive until the output encoder', () => {
    const { tiff16, jpeg8 } = render16(Uint16Array.of(30000, 30000, 30000, 30001, 30001, 30001), params);
    expect(tiff16.readUInt16LE(6) - tiff16.readUInt16LE(0)).toBe(name === 'film' ? -1 : 1);
    expect(jpeg8.subarray(0, 3)).toEqual(jpeg8.subarray(3));
  });
});

test('an achromatic adjustment preserves the gray axis, endpoints and reusable output buffer', () => {
  const core = new RenderCore({ hslParams: { red: { saturation: 80 } } });
  const reference = new RenderCore({});
  const out = [0, 0, 0];
  for (const value of [0, 1 / 65535, 9515 / 65535, 0.5, 65534 / 65535, 1]) {
    expect(core.processPixelFloat(value, value, value, out)).toBe(out);
    expect(out).toEqual(reference.processPixelFloat(value, value, value));
  }
});

test('sparse HSL settings retain neutral neighboring zone weights like shader uniforms', () => {
  const { mergeHSLParams, DEFAULT_HSL_PARAMS } = require('../packages/shared/filmLabHSL');
  const sparse = { orange: { luminance: 27 } };
  const compact = new RenderCore({ hslParams: sparse });
  const expanded = new RenderCore({ hslParams: mergeHSLParams(DEFAULT_HSL_PARAMS, sparse) });
  const rgb = [0.76, 0.58, 0.39];
  expect(compact.processPixelFloat(...rgb)).toEqual(expanded.processPixelFloat(...rgb));
  expect(compact.processPixelFloat(...rgb)[0]).toBeGreaterThan(0.76);
});
