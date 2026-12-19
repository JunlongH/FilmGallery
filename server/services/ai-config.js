/**
 * AI 配置管理服务
 * 
 * 读写 ai_config 表（单行，id=1）
 * 环境变量可覆盖数据库配置（适用于 Docker 部署）
 */
const { getAsync, allAsync, runAsync, withTransaction } = require('../utils/db-helpers');
const { encryptApiKey, decryptApiKey } = require('./ai-keystore');
const defaultProviderUrl = 'https://api.openai.com/v1';

function sharesProviderOrigin(a, b) {
  try {
    const first = new URL(a);
    const second = new URL(b);
    return ['https:', 'http:'].includes(first.protocol) && first.origin === second.origin;
  } catch { return false; }
}

// Older profiles with a private key inherit the default endpoint that existed in
// the same DB snapshot. A pending request must retain that binding across a settings edit.
function bindLoadedModel(model) {
  if (!model?.api_key || model.api_base_url) return model;
  const stored = model.stored_global_base || defaultProviderUrl;
  const destination = process.env.AI_API_BASE_URL || stored;
  if (!sharesProviderOrigin(stored, destination)) return { ...model, api_key: null };
  return { ...model, api_base_url: destination };
}

let migrationError = null;
function getKeyMigrationError() { return migrationError; }
async function migrateLegacyKeys() {
  try {
    const config = await getAsync('SELECT api_key FROM ai_config WHERE id = 1');
    const models = await allAsync('SELECT id, api_key FROM ai_models WHERE api_key IS NOT NULL AND api_key != ?', ['']);
    const isLegacy = value => value && !value.startsWith('enc:') && !value.startsWith('aes:');
    // Encrypt everything before touching the DB. A failed key creation leaves
    // all legacy values intact and disables AI until migration succeeds.
    const pending = [];
    if (isLegacy(config?.api_key)) pending.push({ table: 'ai_config', id: 1, old: config.api_key, encrypted: encryptApiKey(config.api_key) });
    for (const model of models) if (isLegacy(model.api_key)) pending.push({ table: 'ai_models', id: model.id, old: model.api_key, encrypted: encryptApiKey(model.api_key) });
    if (pending.length) await withTransaction(async () => {
      for (const entry of pending) await runAsync(`UPDATE ${entry.table} SET api_key = ? WHERE id = ? AND api_key = ?`, [entry.encrypted, entry.id, entry.old]);
    });
    migrationError = null;
    return pending.length;
  } catch (error) {
    migrationError = error;
    throw error;
  }
}

// 允许更新的字段白名单
const ALLOWED_FIELDS = [
  'api_base_url', 'api_key', 'text_model', 'vision_model',
  'temperature', 'max_tokens', 'monthly_budget_usd', 'monthly_tokens_used',
  'budget_reset_at',
  'allow_image_analysis', 'image_max_resolution',
  'max_tool_calls_per_request',
];

/**
 * 获取当前 AI 配置。环境变量优先级高于数据库值。
 * @returns {Object}
 */
async function getAIConfig() {
  const row = await getAsync('SELECT * FROM ai_config WHERE id = 1');
  const cfg = { ...row };
  delete cfg.engine;

  // 解密 DB 中的 API key（若加密存储）
  if (cfg.api_key) {
    const stored = cfg.api_key;
    cfg.api_key = decryptApiKey(stored);
    if (cfg.api_key && !stored.startsWith('enc:') && !stored.startsWith('aes:')) {
      const encrypted = encryptApiKey(cfg.api_key);
      await runAsync('UPDATE ai_config SET api_key = ? WHERE id = 1 AND api_key = ?', [encrypted, stored]);
    }
  }

  // 环境变量覆盖（适用于 NAS/Docker 部署时通过 compose 注入）
  if (process.env.AI_API_BASE_URL) {
    if (!sharesProviderOrigin(cfg.api_base_url || defaultProviderUrl, process.env.AI_API_BASE_URL)) {
      // A NAS endpoint override cannot rebind a credential stored for a different origin.
      cfg.api_key = null;
      Object.defineProperty(cfg, 'defaultProviderOriginChanged', { value: true });
    }
    cfg.api_base_url = process.env.AI_API_BASE_URL;
  }
  if (process.env.AI_API_KEY)      cfg.api_key      = process.env.AI_API_KEY;
  if (process.env.AI_TEXT_MODEL)   cfg.text_model   = process.env.AI_TEXT_MODEL;
  if (process.env.AI_VISION_MODEL) cfg.vision_model = process.env.AI_VISION_MODEL;

  // 默认值兜底
  cfg.api_base_url             = cfg.api_base_url             || defaultProviderUrl;
  cfg.text_model               = cfg.text_model               || 'gpt-4o-mini';
  cfg.vision_model             = cfg.vision_model             || 'gpt-4o';
  cfg.temperature              = cfg.temperature              ?? 0.7;
  cfg.max_tokens               = cfg.max_tokens               || 2048;
  cfg.monthly_budget_usd       = cfg.monthly_budget_usd       ?? 10.0;
  cfg.monthly_tokens_used      = cfg.monthly_tokens_used      || 0;
  cfg.allow_image_analysis     = cfg.allow_image_analysis     ?? 1;
  cfg.image_max_resolution     = cfg.image_max_resolution     || 'medium';
  // Legacy stored settings cannot disable confirmation for writes.
  cfg.confirm_before_write     = 1;
  cfg.max_tool_calls_per_request = cfg.max_tool_calls_per_request || 15;

  return cfg;
}

/**
 * 更新 AI 配置（仅白名单字段）
 * @param {Object} patch
 */
async function updateAIConfig(patch) {
  if (Object.hasOwn(patch, 'engine')) {
    throw new Error('界面操作固定使用 Pi，请移除配置中的 engine 字段。');
  }
  const checkExpected = Object.hasOwn(patch, 'expected_api_base_url');
  const changesUrl = Object.hasOwn(patch, 'api_base_url');
  const keyUnderOverride = !!patch.api_key && !!process.env.AI_API_BASE_URL;
  if (!changesUrl && !checkExpected && !keyUnderOverride) return writeAIConfig(patch);
  return withTransaction(async () => {
    const row = await getAsync('SELECT api_base_url FROM ai_config WHERE id = 1');
    const previous = row?.api_base_url || defaultProviderUrl;
    if (checkExpected && !sharesProviderOrigin(patch.expected_api_base_url, process.env.AI_API_BASE_URL || previous)) {
      throw Object.assign(new Error('模型服务地址已更改，请刷新并重新输入密钥。'), { code: 'CONFIG_ENDPOINT_CHANGED' });
    }
    if (!changesUrl) {
      if (keyUnderOverride && !sharesProviderOrigin(previous, process.env.AI_API_BASE_URL)) {
        throw new Error('部署地址与已保存地址不同，保存密钥时请同时指定 api_base_url。');
      }
      return writeAIConfig(patch);
    }
    const next = patch.api_base_url || defaultProviderUrl;
    if (previous !== next && !sharesProviderOrigin(previous, next)) {
      if (process.env.AI_API_KEY?.trim() && !process.env.AI_API_BASE_URL?.trim()) {
        throw Object.assign(new Error('请先为环境变量中的 AI_API_KEY 指定 AI_API_BASE_URL，再更换模型服务地址。'), { code: 'ENV_KEY_ORIGIN_LOCKED' });
      }
      // Older model profiles could store a private key with an implicit endpoint.
      await runAsync("UPDATE ai_models SET api_base_url = ? WHERE COALESCE(api_base_url, '') = '' AND COALESCE(api_key, '') != ''", [previous]);
      if (!Object.hasOwn(patch, 'api_key')) patch = { ...patch, api_key: null };
    }
    return writeAIConfig(patch);
  });
}

async function writeAIConfig(patch) {
  const fields = Object.keys(patch).filter(k => ALLOWED_FIELDS.includes(k));
  if (fields.length === 0) return;

  // API key 特殊处理：safeStorage 可用时加密存储
  const values = fields.map(f => {
    if (f === 'api_key' && patch[f]) {
      return encryptApiKey(patch[f]);
    }
    return patch[f];
  });
  const sets   = fields.map(f => `${f} = ?`).join(', ');
  values.push(new Date().toISOString()); // updated_at

  await runAsync(
    `UPDATE ai_config SET ${sets}, updated_at = ? WHERE id = 1`,
    values
  );
}

async function bindModelCredentials(existing, patch) {
  const base = (patch.api_base_url === undefined ? existing.api_base_url : patch.api_base_url) || null;
  if (!patch.api_key && (patch.api_key !== undefined || !existing.api_key)) return { base, key: null };
  if (patch.api_key === undefined && patch.api_base_url === undefined) return { base, key: existing.api_key };
  let storedBase;
  if (!base || (!existing.api_base_url && existing.api_key)) {
    const cfg = await getAsync('SELECT api_base_url FROM ai_config WHERE id = 1');
    storedBase = cfg?.api_base_url || defaultProviderUrl;
  }
  const destination = base || process.env.AI_API_BASE_URL || storedBase;
  if (patch.api_key) return { base: destination, key: encryptApiKey(patch.api_key) };
  const previous = existing.api_base_url || storedBase;
  if (!sharesProviderOrigin(previous, destination)) return { base, key: null };
  return { base: destination, key: existing.api_key };
}

/**
 * AI 是否可用：api_key 已设置且未被环境变量完全禁用
 */
async function isAIAvailable() {
  if (process.env.AI_ENABLED === '0' || process.env.AI_ENABLED === 'false') return false;
  const cfg = await getAIConfig();
  return !!(cfg.api_key && cfg.api_key.trim());
}

/**
 * 检查是否超出月度预算。返回 { ok, reason, used, budget }。
 * monthly_budget_usd 为 0 表示不限制。
 */
async function checkBudget() {
  const month = new Date().toISOString().slice(0, 7);
  await runAsync("UPDATE ai_config SET monthly_tokens_used = CASE WHEN budget_reset_at IS NULL THEN COALESCE(monthly_tokens_used, 0) ELSE 0 END, budget_reset_at = ? WHERE id = 1 AND (budget_reset_at IS NULL OR substr(budget_reset_at, 1, 7) != ?)", [month, month]);
  const cfg = await getAIConfig();
  const budget = cfg.monthly_budget_usd ?? 0;
  const used = cfg.monthly_tokens_used || 0;

  // 预算为 0 = 不限制
  if (budget <= 0) return { ok: true, used, budget: 0 };

  // 估算 token 上限（粗略：$10 ≈ 2M tokens for gpt-4o-mini 价格档）
  // 这里用保守估算 200K tokens/USD
  const tokenLimit = Math.floor(budget * 200000);
  if (used >= tokenLimit) {
    return { ok: false, reason: `已超出月度预算 ($${budget}). 已用约 ${used} tokens, 上限 ${tokenLimit}.`, used, budget };
  }
  return { ok: true, used, budget, tokenLimit };
}

module.exports = { getAIConfig, updateAIConfig, bindModelCredentials, bindLoadedModel, isAIAvailable, checkBudget, migrateLegacyKeys, getKeyMigrationError };
