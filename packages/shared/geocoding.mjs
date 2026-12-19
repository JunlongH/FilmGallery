import shared from './geocoding.js';

export const {
  AMAP_BASE,
  DEFAULT_TIMEOUT,
  NOMINATIM_BASE,
  NOMINATIM_RATE_LIMIT_MS,
  PHOTON_BASE,
  getCityCoordinates,
  reverseGeocode,
  reverseWithAmap,
  reverseWithBigDataCloud,
  reverseWithNominatim,
  reverseWithPhoton,
  searchAddress,
  searchWithAmap,
  searchWithNominatim,
  searchWithPhoton,
} = shared;

export default shared;
