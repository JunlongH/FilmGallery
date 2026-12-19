import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import galleryModule from './gallery.cjs';
import { runTurn } from './agent.mjs';

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, '请求须使用 JSON');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) fail(413, '请求过大');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { fail(400, 'JSON 无效'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, '请求格式无效');
  return body;
}

export async function startLab(port = 0) {
  const source = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  const providerConfig = ['FG_LAB_MODEL', 'FG_LAB_BASE_URL', 'FG_LAB_API_KEY'].map(key => Boolean(process.env[key]?.trim()));
  if (providerConfig.some(Boolean) && !providerConfig.every(Boolean)) {
    throw new Error('直连模式需要同时设置 FG_LAB_MODEL、FG_LAB_BASE_URL 和 FG_LAB_API_KEY。');
  }
  const providerNotice = providerConfig.every(Boolean)
    ? '直连模型模式：发送后，所配置的模型服务会收到你的文字、当前界面和临时图库的工具结果。'
    : '离线演示：Pi 使用脚本模型，支持查询、打开照片和提出入册操作。';
  const html = source.replace('{{PROVIDER_NOTICE}}', providerNotice);
  const gallery = await galleryModule.createGallery();
  const cookieName = 'fg_pi_' + gallery.libraryId;
  const sessions = new Map();
  const controllers = new Set();
  const server = http.createServer(async (req, res) => {
    const json = (status, data) => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
      }
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    try {
      const host = '127.0.0.1:' + server.address().port;
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
        fail(403, '仅允许本机原型页面访问');
      }
      const url = new URL(req.url, 'http://' + host);
      const cookie = (req.headers.cookie || '').split(';').map(value => value.trim())
        .find(value => value.startsWith(cookieName + '='));
      const session = sessions.get(cookie?.slice(cookieName.length + 1));
      if (req.method === 'GET' && url.pathname === '/') {
        if (!session) {
          const id = randomUUID();
          sessions.set(id, { seen: new Set(), operations: new Set(), busy: false });
          res.setHeader('Set-Cookie', cookieName + '=' + id + '; HttpOnly; SameSite=Strict; Path=/');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      if (!session) fail(403, '请从本机原型首页建立会话');
      if (req.method === 'POST' && url.pathname === '/turn') {
        const { message, selectedIds = [], visibleIds = [], view, photoId = null, revision } = await readJson(req);
        if (typeof message !== 'string' || !message.trim() || message.length > 2000) fail(400, '请输入 1 至 2000 字');
        if (typeof view !== 'string' || view.length > 64 || !Number.isSafeInteger(revision) || revision < 0) fail(400, '界面上下文无效');
        if (!Array.isArray(visibleIds) || visibleIds.length > 256 || visibleIds.some(id => !session.seen.has(id))) fail(400, '当前页面的结果无效');
        if (!Array.isArray(selectedIds) || selectedIds.length > 256 || selectedIds.some(id => !session.seen.has(id))) fail(400, '选区包含本会话未打开的结果');
        if (photoId !== null && !session.seen.has(photoId)) fail(400, '照片不在本会话的结果中');
        if (session.busy) fail(409, '当前会话正在处理上一条请求');
        session.busy = true;
        const controller = new AbortController();
        controllers.add(controller);
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        try {
          const selected = selectedIds.length ? await gallery.freeze(selectedIds) : null;
          const answer = await runTurn({ gallery, message: message.trim(), view, photoId, revision, selected, visibleIds, signal: controller.signal });
          if (controller.signal.aborted) return;
          if (answer.uiAction?.type === 'openResults') {
            for (const photo of answer.uiAction.photos) session.seen.add(photo.id);
          }
          if (answer.proposal) session.operations.add(answer.proposal.operationId);
          json(200, { ...answer, libraryId: gallery.libraryId, revision });
        } finally {
          controllers.delete(controller);
          session.busy = false;
        }
        return;
      }
      const readReceipt = req.method === 'GET' && url.pathname === '/receipt';
      const decide = req.method === 'POST' && ['/approve', '/reject'].includes(url.pathname);
      if (!readReceipt && !decide) fail(404, '找不到该操作');
      const id = readReceipt ? url.searchParams.get('id') : (await readJson(req)).operationId;
      if (!session.operations.has(id)) fail(404, '找不到本会话的操作');
      if (readReceipt) json(200, await gallery.receipt(id));
      else json(200, url.pathname === '/approve' ? await gallery.approve(id) : await gallery.reject(id));
    } catch (err) {
      json(err.status || 500, { error: err.status ? err.message : '本轮执行未完成，请检查原型终端或重新查询操作回执。' });
      if (!err.status && !res.destroyed) console.error('[pi-gallery-lab]', err.name);
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (err) {
    await gallery.close();
    throw err;
  }
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: async () => {
      for (const controller of controllers) controller.abort();
      await new Promise(resolve => server.close(resolve));
      await gallery.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lab = await startLab();
  console.log('FilmGallery Pi 临时图库  ' + lab.url);
  process.once('SIGINT', () => { void lab.close(); });
  process.once('SIGTERM', () => { void lab.close(); });
}
