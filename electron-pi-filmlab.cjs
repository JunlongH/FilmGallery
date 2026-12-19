'use strict';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validRequest(payload) {
  const summary = payload?.summary;
  const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
  return typeof payload?.requestId === 'string' && uuid.test(payload.requestId)
    && summary && Array.isArray(summary.meanRgb) && summary.meanRgb.length === 3
    && summary.meanRgb.every(value => inRange(value, 0, 255))
    && inRange(summary.temp, -100, 100) && inRange(summary.tint, -100, 100);
}

function registerPiFilmLab(ipcMain, { allowedSender }) {
  const active = new Map();
  const trusted = event => event.senderFrame && event.senderFrame === event.sender.mainFrame && allowedSender(event);
  ipcMain.on('pi-filmlab:mode', event => {
    const configured = ['FG_LAB_MODEL', 'FG_LAB_BASE_URL', 'FG_LAB_API_KEY'].some(key => Boolean(process.env[key]));
    event.returnValue = trusted(event) ? (configured ? 'live' : 'scripted') : null;
  });
  ipcMain.handle('pi-filmlab:cancel', (event, id) => {
    const job = active.get(event.sender.id);
    if (!trusted(event) || !job || job.id !== id) return false;
    job.controller.abort();
    return true;
  });
  ipcMain.handle('pi-filmlab:recipes', async (event, payload) => {
    if (!trusted(event)) throw new Error('仅限 FilmLab 编辑器调用');
    if (!validRequest(payload)) throw new Error('FilmLab 预览参数无效');
    const { sender } = event;
    const senderId = sender.id;
    const job = { id: payload.requestId, controller: new AbortController() };
    active.get(senderId)?.controller.abort();
    active.set(senderId, job);
    const stop = () => job.controller.abort();
    const lifetime = ['destroyed', 'render-process-gone', 'did-navigate'];
    for (const name of lifetime) sender.once(name, stop);
    try {
      const { proposeFilmLabRecipes } = await import('./tools/pi-gallery-lab/agent.mjs');
      const { temp, tint, meanRgb } = payload.summary;
      const result = await proposeFilmLabRecipes({ requestId: job.id, summary: { temp, tint, meanRgb: [...meanRgb] }, signal: job.controller.signal });
      job.controller.signal.throwIfAborted();
      return result;
    } catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND') throw new Error('请在 tools/pi-gallery-lab 目录执行 npm ci 安装 Pi 原型依赖。');
      throw error;
    } finally {
      for (const name of lifetime) sender.removeListener(name, stop);
      if (active.get(senderId) === job) active.delete(senderId);
    }
  });
}

module.exports = { registerPiFilmLab };
