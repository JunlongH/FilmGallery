import shared from './filmLabWhiteBalance.js';

export const {
  computeWBGains,
  computeWBGainsLegacy,
  kelvinToRGB,
  sliderToKelvin,
  solveTempTintFromSample,
} = shared;

export default shared;
