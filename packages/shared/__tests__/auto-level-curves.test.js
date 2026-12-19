const { RenderCore } = require('../render/RenderCore');

const range = (low, high) => [{ x: low, y: 0 }, { x: high, y: 255 }];
const scan = Uint8Array.from([72, 51, 40, 255, 160, 70, 40, 255]);

test('repeated Auto Levels leaves the stretched curve in place and ignores rotated padding', () => {
  const core = new RenderCore();
  const padded = Uint8Array.from([...scan, 0, 0, 0, 0, 255, 255, 255, 0]);
  const curves = core.measureAutoLevelCurves(padded);
  expect(curves.red).toEqual(range(72, 160));
  expect(curves.green).toEqual(range(51, 70));
  expect(curves.blue).toBe(core.params.curves.blue);
  const second = new RenderCore({ curves });
  expect(second.measureAutoLevelCurves(scan)).toBe(curves);
  expect(second.measureAutoLevelCurves(new Uint8Array(16))).toBe(curves);
});

test('uses the master curve and upstream recipe but excludes existing channel curves and later color adjustments', () => {
  const master = [{ x: 0, y: 0 }, { x: 128, y: 170 }, { x: 255, y: 255 }];
  const oldBlue = range(30, 99);
  const upstream = { red: 1.1, curves: { rgb: master } };
  const expected = new RenderCore(upstream);
  const rendered = [0, 4].map(i => expected.processPixelFloat(scan[i] / 255, scan[i + 1] / 255, scan[i + 2] / 255));
  const edited = {
    ...upstream, curves: { rgb: master, red: range(60, 190), green: range(10, 81), blue: oldBlue },
    saturation: -100, hsl: { red: { hue: 50, luminance: 85 } },
    splitTone: { highlights: { hue: 50, saturation: 90 } },
  };
  const measured = new RenderCore(edited).measureAutoLevelCurves(scan);
  expect(measured.rgb).toBe(master);
  expect(measured.blue).toBe(oldBlue);
  for (const [c, color] of ['red', 'green'].entries()) {
    expect(measured[color]).toEqual(range(...rendered.map(rgb => Math.round(rgb[c] * 255))));
  }
  expect(new RenderCore({ ...edited, curves: measured }).measureAutoLevelCurves(scan)).toBe(measured);
});
