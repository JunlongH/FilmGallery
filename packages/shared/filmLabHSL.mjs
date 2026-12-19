import shared from './filmLabHSL.js';

export const {
  DEFAULT_HSL_PARAMS,
  HSL_CHANNELS,
  HSL_CHANNEL_ORDER,
  applyHSLFloat,
  applyHSL,
  applyHSLToArray,
  calculateChannelWeight,
  createSingleChannelHSL,
  hslToRgbFloat,
  hslToRgb,
  hueDistance,
  isDefaultHSL,
  mergeHSLParams,
  rgbToHsl,
  validateHSLParams,
} = shared;

export default shared;
