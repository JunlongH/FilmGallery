import shared from './filmLabSplitTone.js';

export const {
  DEFAULT_SPLIT_TONE_PARAMS,
  LUMINANCE_CONFIG,
  SPLIT_TONE_PRESETS,
  applySplitToneFloat,
  applySplitTone,
  applySplitToneFast,
  applySplitToneToArray,
  calculateLuminance,
  calculateZoneWeights,
  isDefaultSplitTone,
  mergeSplitToneParams,
  prepareSplitToneFloat,
  prepareSplitTone,
  smoothstep,
  validateSplitToneParams,
} = shared;

export default shared;
