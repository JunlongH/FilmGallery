import shared from './portDiscovery.js';

export const {
  APP_IDENTIFIER,
  DEFAULT_PORT,
  DISCOVERY_ENDPOINT,
  DISCOVERY_MODE,
  DISCOVERY_TIMEOUT,
  MDNS_CONFIG,
  PORT_SCAN_RANGE,
  buildDiscoverUrl,
  buildUrl,
  cleanIpAddress,
  extractPort,
  isPrivateIp,
  recommendDiscoveryMode,
} = shared;

export default shared;
