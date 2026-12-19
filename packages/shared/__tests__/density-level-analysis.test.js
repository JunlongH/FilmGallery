const { RenderCore } = require('../render/RenderCore');

test('rotated padding cannot widen the measured density range; opaque black still counts', () => {
  const core = new RenderCore({ baseMode: 'log' });
  const scan = Uint8Array.from([80, 64, 120, 255, 169, 64, 120, 255]);
  const withCorners = Uint8Array.from([...scan, 0, 0, 0, 0, 255, 255, 255, 0]);
  expect(core.measureLogDensityLevels(withCorners)).toEqual(core.measureLogDensityLevels(scan));
  expect(core.measureLogDensityLevels(withCorners).red).toEqual({ min: 0.16, max: 0.52 });
  withCorners[11] = 255;
  expect(core.measureLogDensityLevels(withCorners).red.max).toBe(3);
  expect(core.measureLogDensityLevels(new Uint8Array(16))).toBeNull();
});

test.each([false, true])('analysis samples the same stage as the float renderer, linear domain %s', linearDomainInversion => {
  const core = new RenderCore({
    inverted: true, filmCurveEnabled: true, filmCurveProfile: 'default',
    filmCurveGammaR: 0.5, filmCurveGammaG: 0.65, filmCurveGammaB: 0.8,
    filmCurveToe: 0.1, baseMode: 'log', baseDensityR: 0.2, baseDensityB: 0.05,
    densityLevelsEnabled: true, linearDomainInversion,
  });
  const channelDensities = [[], [], []];
  jest.spyOn(core, '_applyDensityLevelsFloat').mockImplementation((...channels) => {
    channels.forEach((t, i) => channelDensities[i].push(-Math.log10(Math.max(t, 0.001))));
    return channels;
  });
  const scan = Uint8Array.from([30, 45, 60, 255, 120, 135, 150, 255]);
  for (let i = 0; i < scan.length; i += 4) {
    core.processPixelFloat(scan[i] / 255, scan[i + 1] / 255, scan[i + 2] / 255);
  }
  const levels = core.measureLogDensityLevels(scan);
  for (const [i, name] of ['red', 'green', 'blue'].entries()) {
    const bins = channelDensities[i].map(d => Math.max(0, Math.min(299, Math.round(d * 100))));
    expect(levels[name]).toEqual({
      min: Math.max(0, Math.min(...bins) - 2) / 100,
      max: Math.min(300, Math.max(...bins) + 2) / 100,
    });
  }
});
