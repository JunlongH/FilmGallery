const { buildCompositeFloatCurveLUT } = require('../packages/shared/filmLabCurves');
const { FILM_CURVE_PROFILES } = require('../packages/shared/filmLabCurve');
const { buildCombinedLUT, getEffectiveInverted } = require('../packages/shared/filmLabHelpers');

// Resolve portable recipes inside the worker so downloads and library exports
// use the same textures. Older callers can still supply precompiled textures.
function prepareGpuRecipe(params = {}) {
  const recipe = { ...params, inverted: getEffectiveInverted(params.sourceType, params.inverted) };
  if (params.curves) {
    recipe.toneCurveLutFloat ??= buildCompositeFloatCurveLUT(params.curves);
    recipe.toneCurveLut ??= Uint8Array.from(
      buildCompositeFloatCurveLUT(params.curves, { resolution: 256 }),
      value => Math.round(value * 255)
    );
  }
  if (!params.lut3d && (params.lut1 || params.lut2)) {
    const slot = (lut, intensity) => lut && { ...lut, intensity: intensity ?? lut.intensity ?? 1 };
    recipe.lut3d = buildCombinedLUT(slot(params.lut1, params.lut1Intensity), slot(params.lut2, params.lut2Intensity));
  }
  const profile = params.filmCurveEnabled && FILM_CURVE_PROFILES[params.filmCurveProfile];
  if (profile) {
    for (const field of ['Gamma', 'GammaR', 'GammaG', 'GammaB', 'DMin', 'DMax', 'Toe', 'Shoulder']) {
      const key = field[0].toLowerCase() + field.slice(1);
      recipe['filmCurve' + field] ??= profile[key];
    }
  }
  return recipe;
}

module.exports = { prepareGpuRecipe };
