const unavailable = { code: 'PI_UNAVAILABLE', message: 'Pi 界面规划需要 Node.js 22.19 以上及服务端的 Pi/MCP 依赖。' };
const unconfigured = { code: 'PI_PROVIDER_UNCONFIGURED', message: '请配置所选模型服务的 API 地址、模型和对应的密钥。' };

function supportsPi(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 19);
}

function providerUrl(value) {
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.hash && !url.search) return url;
  } catch { /* invalid or unset */ }
  return null;
}

function resolveProvider(config, profile) {
  const base = providerUrl(profile?.api_base_url || config.api_base_url);
  const globalOrigin = providerUrl(config.api_base_url)?.origin;
  const model = (profile?.model_id || config.text_model)?.trim();
  const profileKey = (profile?.api_base_url || !config.defaultProviderOriginChanged) && profile?.api_key?.trim();
  const apiKey = profileKey || (base && base.origin === globalOrigin ? config.api_key?.trim() : '');
  if (!base || !model || !apiKey) return null;
  const maxTokens = Math.min(256, Number.isSafeInteger(config.max_tokens) && config.max_tokens > 0 ? config.max_tokens : 256);
  return { model, baseUrl: base.href, apiKey, maxTokens };
}

async function planUi(config, profile, frame, signal) {
  if (!supportsPi()) return { unavailable };
  const provider = resolveProvider(config, profile);
  if (!provider) return { unavailable: unconfigured };
  let adapter;
  try { adapter = await import('./pi-ui/planner.mjs'); }
  catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') return { unavailable };
    throw error;
  }
  signal.throwIfAborted();
  return adapter.plan({ provider, frame, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
}

module.exports = { planUi, resolveProvider, supportsPi };
