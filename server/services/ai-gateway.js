/**
 * AI Gateway — OpenAI 兼容 API 适配器
 * 
 * 支持所有 OpenAI 兼容端点：
 *   OpenAI / Azure OpenAI / DeepSeek / Ollama / Together / Groq / vLLM
 * 
 * 懒加载：仅在首次使用时创建 OpenAI 客户端，配置变更时自动重建。
 */
const { OpenAI } = require('openai');
const { getAIConfig } = require('./ai-config');

// 当前客户端实例及其配置指纹（用于检测配置变更）
let _client = null;
let _clientHash = null;

/**
 * 计算配置指纹（用于检测 api_base_url / api_key 变更）
 */
function configHash(cfg) {
  return `${cfg.api_base_url}|${cfg.api_key || ''}`;
}

/**
 * 获取（或重建）OpenAI 客户端
 */
async function getClient(override) {
  const cfg = await getAIConfig();

  // 临时覆盖时创建独立客户端（不缓存）
  if (override && (override.api_base_url || override.api_key)) {
    let sameOrigin = false;
    try { sameOrigin = !override.api_base_url || new URL(override.api_base_url).origin === new URL(cfg.api_base_url).origin; } catch { /* invalid URL will fail in the client */ }
    const profileKey = (override.api_base_url || !cfg.defaultProviderOriginChanged) && override.api_key;
    const tmpClient = new OpenAI({
      apiKey:  profileKey || (sameOrigin ? cfg.api_key : null) || 'no-key',
      baseURL: override.api_base_url || cfg.api_base_url,
      timeout: 120_000,
      maxRetries: 1,
    });
    return { client: tmpClient, cfg };
  }

  const hash = configHash(cfg);

  if (!_client || _clientHash !== hash) {
    _client = new OpenAI({
      apiKey:  cfg.api_key || 'no-key',
      baseURL: cfg.api_base_url,
      timeout: 120_000,
      maxRetries: 1,
    });
    _clientHash = hash;
  }
  return { client: _client, cfg };
}

/**
 * 非流式对话补全（用于工具调用循环阶段）
 * 
 * @param {Object} opts
 * @param {Array}  opts.messages
 * @param {Array}  [opts.tools]
 * @param {string} [opts.model]
 * @returns {Promise<Object>} OpenAI ChatCompletion response
 */
async function chatCompletion({ messages, tools, model, override, signal, maxTokens, maxRetries, timeout }) {
  const { client, cfg } = await getClient(override);
  const params = {
    model: model || cfg.text_model,
    messages,
    temperature: cfg.temperature,
    max_tokens: maxTokens == null ? cfg.max_tokens : Math.min(cfg.max_tokens, maxTokens),
  };
  if (tools && tools.length > 0) {
    params.tools = tools;
    params.tool_choice = 'auto';
  }
  const options = { signal };
  if (maxRetries != null) options.maxRetries = maxRetries;
  if (timeout != null) options.timeout = timeout;
  return client.chat.completions.create(params, options);
}

/**
 * 流式对话补全（用于最终回复阶段）
 * 
 * @param {Object} opts
 * @param {Array}  opts.messages
 * @param {string} [opts.model]
 * @returns {AsyncIterable} 流式 chunks
 */
async function* chatCompletionStream({ messages, model, tools, override, signal }) {
  const { client, cfg } = await getClient(override);
  const params = {
    model: model || cfg.text_model,
    messages,
    temperature: cfg.temperature,
    max_tokens: cfg.max_tokens,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (tools && tools.length) { params.tools = tools; params.tool_choice = 'auto'; }
  const stream = await client.chat.completions.create(params, { signal });
  for await (const chunk of stream) {
    yield chunk;
  }
}

/**
 * 测试连接：发送一条简单消息，返回模型名称
 */
async function testConnection() {
  const { client, cfg } = await getClient();
  const res = await client.chat.completions.create({
    model: cfg.text_model,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 5,
  });
  return { ok: true, model: res.model || cfg.text_model };
}

/**
 * 获取可用模型列表（不是所有端点都支持，失败时返回 null）
 */
async function listModels() {
  try {
    const { client } = await getClient();
    const res = await client.models.list();
    return (res.data || []).sort((a, b) => (a.id > b.id ? 1 : -1));
  } catch {
    return null;
  }
}

module.exports = { chatCompletion, chatCompletionStream, testConnection, listModels };
