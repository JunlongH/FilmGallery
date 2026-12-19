// Local fixture server and, in NAS mode, the production export-storage router.
const fs = require('fs');
const path = require('path');
const express = require('../server/node_modules/express');
const { files, token, output, dataRoot, mode, delay } = JSON.parse(process.env.FG_BATCH_FIXTURE);
process.env.DB_PATH = path.join(dataRoot, 'receipts.sqlite');
process.env.ALLOWED_BROWSE_PATHS = output;
process.env.SERVER_MODE = 'nas';
process.env.DATA_ROOT = path.join(dataRoot, 'data');
process.env.UPLOADS_ROOT = path.join(process.env.DATA_ROOT, 'uploads');
fs.mkdirSync(process.env.UPLOADS_ROOT, { recursive: true });
const app = express();
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', 'null');
  res.set('Access-Control-Allow-Headers', 'Authorization,Content-Type,Cache-Control');
  res.set('Access-Control-Allow-Credentials', 'true');
  res.set('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.end();
  if (req.headers.authorization !== 'Bearer ' + token) return res.sendStatus(403);
  if (delay && ((req.method === 'GET' && req.path.startsWith('/uploads/')) ||
      (mode === 'nas' && req.method === 'POST' && req.path === '/api/export-storage'))) {
    return setTimeout(next, delay);
  }
  next();
});
if (mode === 'nas') app.use('/api/export-storage', require('../server/routes/export-storage'));
app.get('/api/photos/single/:id', (req, res) => {
  const file = files[Number(req.params.id) - 1];
  if (!file) return res.sendStatus(404);
  res.json({ original_rel_path: req.params.id + path.extname(file) });
});
app.get('/uploads/:name', (req, res) => {
  const match = /^(\d+)\.[a-z\d]+$/i.exec(req.params.name);
  const file = match && files[Number(match[1]) - 1];
  if (!file) return res.sendStatus(404);
  res.sendFile(file);
});
const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
process.on('disconnect', () => server.close(() => process.exit(0)));
