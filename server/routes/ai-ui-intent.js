const catalog = require('@filmgallery/shared/agentUiCatalog');
const { checkBudget, getAIConfig } = require('../services/ai-config');
const pi = require('../services/ai-ui-pi');
const { runAsync } = require('../utils/db-helpers');

const actions = new Map();
const states = new Map();
for (const surface of Object.values(catalog)) {
  for (const [id, label] of Object.entries(surface.actions)) actions.set(id, { id, label, surface: surface.label });
  for (const [id, label] of Object.entries(surface.states)) states.set(id, { id, label, surface: surface.label });
}

function knownIds(ids, catalogById) {
  return Array.isArray(ids) && ids.length <= catalogById.size && ids.every(id => catalogById.has(id));
}

module.exports = async function planUiIntent(req, res, next) {
  const { message, actions: offered, active = [] } = req.body || {};
  if (!req.body || Object.keys(req.body).some(key => !['message', 'actions', 'active'].includes(key)) ||
      typeof message !== 'string' || !message.trim() || message.length > 2000 ||
      !knownIds(offered, actions) || !knownIds(active, states)) {
    return res.status(400).json({ error: '请提供简短指令和当前可用的界面动作、状态编号。' });
  }
  if (!offered.length) return res.json({ action: null });

  const controller = new AbortController();
  const disconnect = () => { if (!res.writableEnded) controller.abort(); };
  res.once('close', disconnect);
  try {
    const budget = await checkBudget();
    if (controller.signal.aborted) return;
    if (!budget.ok) return res.status(429).json({ error: budget.reason });

    const model = res.locals.uiModel;
    const config = await getAIConfig();
    if (controller.signal.aborted) return;
    const frame = { message: message.trim(), actions: offered.map(id => actions.get(id)), active: active.map(id => states.get(id)) };
    let result;
    try {
      result = await pi.planUi(config, model, frame, controller.signal);
    } catch {
      if (!controller.signal.aborted) res.status(502).json({ error: '界面规划模型请求失败。' });
      return;
    }

    const { tokens, intent, unavailable, failed } = result;
    if (Number.isSafeInteger(tokens) && tokens > 0) {
      await runAsync('UPDATE ai_config SET monthly_tokens_used = COALESCE(monthly_tokens_used, 0) + ? WHERE id = 1', [tokens]);
    }
    if (controller.signal.aborted) return;
    if (unavailable) return res.status(503).json({ code: unavailable.code, error: unavailable.message });
    if (failed) return res.status(502).json({ error: '界面规划模型请求失败。' });
    if (!intent || Object.keys(intent).length !== 1 || !Object.hasOwn(intent, 'action') ||
        !(intent.action === null || offered.includes(intent.action))) {
      return res.status(502).json({ error: '模型未返回有效的界面动作。' });
    }
    return res.json({ action: intent.action });
  } catch (err) {
    if (!controller.signal.aborted) next(err);
  } finally {
    res.off('close', disconnect);
  }
};
