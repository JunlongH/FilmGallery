const { app, BrowserWindow, dialog, ipcMain, Tray, Menu, nativeImage, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { createDesktopDownloadExport, createDesktopRenderExport } = require('./electron-download-export');
const { createRenderOnlyResult } = require('./electron-gpu/render-only');

const isDev = process.env.ELECTRON_DEV === 'true' || !app.isPackaged;
const packageInfo = require('./package.json');
const clientOnly = packageInfo.filmgalleryClientOnly === true;
const enablePiFilmLab = !app.isPackaged && process.env.FG_PI_FILMLAB_LAB === '1';

// Windows taskbar / Linux dock pinning identity
// Must be set before any BrowserWindow is created
try { app.setAppUserModelId(clientOnly ? 'com.yourorg.filmgallery.client' : 'com.yourorg.filmgallery'); } catch (_) {}
try { app.setName(clientOnly ? 'FilmGallery-Client' : 'FilmGallery'); } catch (_) {}
if (clientOnly) {
  const profile = app.commandLine.getSwitchValue('user-data-dir') || path.join(app.getPath('appData'), 'FilmGallery-Client');
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
}
try { app.setDesktopName('filmgallery'); } catch (_) {}

// Q2: Enable WebGL / GPU acceleration under Windows Remote Desktop (RDP).
// RDP uses the "Microsoft Remote Display Adapter" (software driver) which
// Electron/Chromium detects as a blocked GPU, silently disabling WebGL.
// On a machine with a physical 4080 GPU accessed via RDP, this causes both
// the FilmLab WebGL preview and the GPU export window to fail.
//
// These flags must be set BEFORE app.whenReady (Chromium reads them during
// GPU init at startup). They are safe on non-RDP systems too — they just
// prevent Chromium from disabling GPU acceleration.
try {
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-unsafe-swiftshader');
  app.commandLine.appendSwitch('use-gl', 'desktop');
  // Allow WebGL in the hidden GPU worker window even without a display
  app.commandLine.appendSwitch('enable-gpu-rasterization');
} catch (_) { /* commandLine switches are best-effort */ }
let mainWindow = null;
let tray = null;
let isQuitting = false;
let serverProcess = null;
let managedSetupToken = null;
let appConfig = {};
let gpuWindow = null;
let gpuJobs = new Map();
let windowState = null;
// Renderer-reported account session token. Media subresource requests (<img>)
// cannot carry Authorization headers, so the main process injects them for
// same-origin API requests (see onBeforeSendHeaders in createWindow).
let rendererAuthToken = null;
let rendererAuthBase = null;
let selectedExportDirectories = new Set();
let selectedExportSessionKey = null;
function getExportSessionKey() {
  return JSON.stringify([rendererAuthBase, rendererAuthToken]);
}
function syncExportDirectorySession() {
  const key = getExportSessionKey();
  if (selectedExportSessionKey !== key) {
    selectedExportDirectories.clear();
    selectedExportSessionKey = key;
  }
}
const desktopDownloadExport = createDesktopDownloadExport({
  getSession: () => ({ apiBase: rendererAuthBase, token: rendererAuthToken }),
  getSelectedDirectories: () => { syncExportDirectorySession(); return [...selectedExportDirectories]; },
  isTrustedSender: event => !!mainWindow && !mainWindow.isDestroyed() && event?.sender === mainWindow.webContents,
});
const desktopRenderExport = createDesktopRenderExport({
  getSession: () => ({ apiBase: rendererAuthBase, token: rendererAuthToken }),
  getSelectedDirectories: () => { syncExportDirectorySession(); return [...selectedExportDirectories]; },
  isTrustedSender: event => !!mainWindow && !mainWindow.isDestroyed() && event?.sender === mainWindow.webContents,
});
const { normalizeApiBase, mayAttachSession } = require('./electron-auth-scope');

if (enablePiFilmLab) {
  require('./electron-pi-filmlab.cjs').registerPiFilmLab(ipcMain, {
    allowedSender: event => !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents
      && new URL(event.senderFrame.url).origin === 'http://localhost:3000',
  });
}

// Dynamic port allocated by the server (default 4000 for dev mode)
let actualServerPort = 4000;
// Plaintext loopback port when the server runs HTTPS on the main port
// (server prints SERVER_HTTP_PORT:<port>; null when server is plain HTTP).
let actualServerHttpPort = null;
let serverPortResolve = null; // Promise resolver for port capture

// Port the renderer/probes/shutdown should talk to (always plain HTTP).
function loopbackHttpPort() {
  return actualServerHttpPort || actualServerPort;
}

function getWindowStatePath() {
  try { return path.join(app.getPath('userData'), 'window-state.json'); } catch (_) { return path.join(__dirname, 'window-state.json'); }
}

function loadWindowState() {
  const p = getWindowStatePath();
  try {
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, 'utf-8');
      const s = JSON.parse(raw);
      if (s && typeof s === 'object') return s;
    }
  } catch (_) {}
  return { width: 1200, height: 800, isMaximized: false };
}

function saveWindowState(win) {
  try {
    if (!win || win.isDestroyed()) return;
    const bounds = win.getBounds();
    const data = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized: win.isMaximized(),
    };
    const p = getWindowStatePath();
    fs.writeFileSync(p, JSON.stringify(data));
  } catch (_) {}
}

// Full desktop installs carry the same native decoder as the server. The NAS
// thin client decodes TIFF locally in its browser worker when this is absent.
function getTiffDecoder() {
  const serverRoot = path.join(app.isPackaged ? process.resourcesPath : __dirname, 'server');
  const decoder = path.join(serverRoot, 'services', 'render-16bit.js');
  return fs.existsSync(decoder) ? require(decoder).decodeSrgbRgba8 : null;
}

const LOG = (...args) => {
  try {
    const logDir = app.getPath ? app.getPath('userData') : __dirname;
    const p = path.join(logDir, 'electron-main.log');
    fs.appendFileSync(p, `[${new Date().toISOString()}] ${args.join(' ')}\n`);
  } catch (e) {
    // ignore
  }
};

// LOG defined earlier to be usable during early startup

function probeBackend(url, timeout = 1200) {
  return new Promise((resolve) => {
    try {
      const req = http.get(url, (res) => {
        res.destroy();
        resolve(true);
      });
      req.on('timeout', () => { try { req.destroy(); } catch (_) {}; resolve(false); });
      req.on('error', () => resolve(false));
      req.setTimeout(timeout);
    } catch (_) {
      resolve(false);
    }
  });
}

async function startServer() {
  if (clientOnly) return;
  if (serverProcess) {
    LOG('startServer: server already running, skipping spawn');
    return;
  }

  // In dev mode, check if a dev server is already running on the default port
  if (isDev) {
    const apiProbeUrl = 'http://127.0.0.1:4000/api/auth/status';
    const backendUp = await probeBackend(apiProbeUrl, 500);

    if (backendUp) {
      LOG('startServer: using existing development backend');
      actualServerPort = 4000;
      return;
    }
  }
  // In production mode, we use dynamic port, no need to kill any process

  const serverDir = path.join(process.resourcesPath || __dirname, 'server');
  LOG('startServer, serverDir=', serverDir);
  actualServerHttpPort = null; // reset; re-captured from SERVER_HTTP_PORT marker

  const serverEntry = path.join(serverDir, 'server.js');
  if (!fs.existsSync(serverEntry)) {
    LOG('server entry not found', serverEntry);
    return;
  }

  const outLog = path.join(app.getPath('userData'), 'server-out.log');
  const errLog = path.join(app.getPath('userData'), 'server-err.log');
  LOG('server logs', outLog, errLog);

  // Always use Electron's embedded Node to avoid native module ABI mismatch
  try {
    const cmd = process.execPath;
    const args = [serverEntry];
    LOG('attempt spawn', cmd, args.join(' '));
    managedSetupToken = crypto.randomBytes(32).toString('base64url');
    const env = { ...process.env, USER_DATA: app.getPath('userData'), ELECTRON_RUN_AS_NODE: '1', FG_SETUP_TOKEN: managedSetupToken };
    if (appConfig && typeof appConfig.dataRoot === 'string' && appConfig.dataRoot.trim()) {
      env.DATA_ROOT = appConfig.dataRoot.trim();
      LOG('startServer: DATA_ROOT set to', env.DATA_ROOT);
    }
    if (appConfig && typeof appConfig.uploadsRoot === 'string' && appConfig.uploadsRoot.trim()) {
      env.UPLOADS_ROOT = appConfig.uploadsRoot.trim();
      LOG('startServer: UPLOADS_ROOT set to', env.UPLOADS_ROOT);
    }
    if (appConfig && appConfig.writeThrough) {
      env.DB_WRITE_THROUGH = '1';
      env.DB_ONEDRIVE_WRITE_THROUGH = '1';
    }
    // Extra SAN entries for the self-signed TLS cert (e.g. a public IP behind
    // NAT that isn't on any local interface). Set "tlsExtraSan" in config.json.
    if (appConfig && typeof appConfig.tlsExtraSan === 'string' && appConfig.tlsExtraSan.trim()) {
      env.FG_TLS_EXTRA_SAN = appConfig.tlsExtraSan.trim();
      LOG('startServer: FG_TLS_EXTRA_SAN set to', env.FG_TLS_EXTRA_SAN);
    }
    LOG('startServer: spawning with env DATA_ROOT=', env.DATA_ROOT, 'UPLOADS_ROOT=', env.UPLOADS_ROOT);
    
    // Create a promise to wait for port capture
    const portCapturePromise = new Promise((resolve) => {
      serverPortResolve = resolve;
      // Timeout fallback in case SERVER_PORT marker is not received
      setTimeout(() => resolve(isDev ? 4000 : actualServerPort), 5000);
    });
    
    serverProcess = spawn(cmd, args, {
      cwd: serverDir,
      shell: false,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
    
    // Parse stdout to capture the dynamic port
    serverProcess.stdout && serverProcess.stdout.on('data', d => {
      const str = d.toString();
      fs.appendFileSync(outLog, str);
      
      // Parse SERVER_PORT:xxxx marker
      const match = str.match(/SERVER_PORT:(\d+)/);
      if (match) {
        actualServerPort = parseInt(match[1], 10);
        LOG(`Captured server port: ${actualServerPort}`);
        if (serverPortResolve) {
          serverPortResolve(actualServerPort);
          serverPortResolve = null;
        }
      }
      // Parse SERVER_HTTP_PORT:xxxx marker (plaintext loopback mirror when
      // TLS is enabled on the main port)
      const httpMatch = str.match(/SERVER_HTTP_PORT:(\d+)/);
      if (httpMatch) {
        actualServerHttpPort = parseInt(httpMatch[1], 10);
        LOG(`Captured server HTTP loopback port: ${actualServerHttpPort}`);
      }
    });
    serverProcess.stderr && serverProcess.stderr.on('data', d => fs.appendFileSync(errLog, d));
    serverProcess.on('error', e => {
      LOG('server spawn error', cmd, e && e.message);
      fs.appendFileSync(errLog, `spawn error ${e && e.message}\n`);
    });
    serverProcess.on('exit', (code, sig) => {
      LOG('server process exit', code, sig);
      fs.appendFileSync(errLog, `process exit ${code} ${sig}\n`);
      serverProcess = null;
    });
    LOG('spawned, pid=', serverProcess.pid);
    fs.appendFileSync(outLog, `spawned ${cmd} ${args.join(' ')} pid=${serverProcess.pid}\n`);
    
    // Wait for port to be captured before returning
    const capturedPort = await portCapturePromise;
    LOG(`Server started on port: ${capturedPort}`);
  } catch (e) {
    LOG('Failed to start server', e && e.message);
    fs.appendFileSync(errLog, `Failed to start server ${e && e.message}\n`);
  }
}



function stopServer() {
  const child = serverProcess;
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    let forceTimer, finishTimer;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(forceTimer); clearTimeout(finishTimer);
      child.removeListener('exit', finish);
      if (serverProcess === child) serverProcess = null;
      managedSetupToken = null;
      resolve();
    };
    child.once('exit', finish);
    forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch (_) {}
      }
      finishTimer = setTimeout(finish, 2000);
    }, 12000);
    try {
      if (child.connected) child.send({ type: 'filmgallery-shutdown' }, err => { if (err) { try { child.kill('SIGTERM'); } catch (_) {} } });
      else child.kill('SIGTERM');
    } catch (_) { try { child.kill('SIGTERM'); } catch (_) {} }
  });
}

async function waitForUrl(url, timeout = 10000, interval = 300) {
  const target = new URL(url);
  const transport = target.protocol === 'https:' ? https : http;
  const deadline = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    (function check() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return reject(new Error('timeout'));
      const retry = () => setTimeout(check, Math.min(interval, Math.max(0, deadline - Date.now())));
      const req = transport.get(target, res => {
        clearTimeout(timer);
        res.destroy();
        if (res.statusCode === 200) resolve(true);
        else retry();
      });
      const timer = setTimeout(() => req.destroy(new Error('timeout')), Math.min(2000, remaining));
      req.once('error', () => {
        clearTimeout(timer);
        retry();
      });
    })();
  });
}

function createTray() {
  if (tray) return tray;
  try {
    const iconCandidates = [
      path.join(__dirname, 'assets', 'tray.png'),
      // buildResources (electron-builder) copies icons to buildResources dir (assets) or build
      path.join(process.resourcesPath || __dirname, 'assets', 'icon.png'),
      path.join(process.resourcesPath || __dirname, 'build', 'icon.png'),
      path.join(process.resourcesPath || __dirname, 'app.asar.unpacked', 'assets', 'icon.png'),
      path.join(__dirname, 'assets', 'icon.png'),
      path.join(__dirname, 'build', 'icon.png')
    ];
    const iconPath = iconCandidates.find(p => fs.existsSync(p));
    let image = undefined;
    if (iconPath) {
      image = nativeImage.createFromPath(iconPath);
      // On Windows tray prefers a small (16x16 or 24x24) icon; downscale if large
      try {
        const size = image.getSize();
        if (size.width > 64) {
          image = image.resize({ width: 24, height: 24 });
        } else if (size.width > 32) {
          image = image.resize({ width: 24, height: 24 });
        } else if (size.width > 24) {
          image = image.resize({ width: 24, height: 24 });
        }
      } catch (e) {
        LOG('tray resize error', e && e.message);
      }
    } else {
      LOG('Tray icon not found. Checked:', iconCandidates.join(' | '));
      // Fallback: embed a small base64 PNG
      const base64 = 'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAYAAADgdz34AAAAHUlEQVRIS+3OIQEAAAgDINc/9K3hKBk0MBm0MBm0MBm0MJvgAqJBA4TGAAAAAElFTkSuQmCC';
      image = nativeImage.createFromData(Buffer.from(base64, 'base64')).resize({ width:24, height:24 });
    }
    tray = new Tray(image || nativeImage.createEmpty());
    
    // Build tray menu - hide backend options in remote/hybrid mode
    const serverMode = appConfig.serverMode || 'local';
    const isLocalMode = serverMode === 'local';
    
    const menuTemplate = [
      { label: '显示窗口', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
    ];
    
    if (isLocalMode) {
      menuTemplate.push({ label: '重启后端', click: async () => { await stopServer(); startServer(); } });
    } else {
      menuTemplate.push({ label: `模式: ${serverMode}`, enabled: false });
    }
    
    menuTemplate.push(
      { type: 'separator' },
      { label: '退出', click: async () => { isQuitting = true; await stopServer(); app.quit(); } }
    );
    
    const contextMenu = Menu.buildFromTemplate(menuTemplate);
    tray.setToolTip('Film Gallery');
    tray.setContextMenu(contextMenu);
    tray.on('click', () => { if (mainWindow) { mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show(); } });
    LOG('Tray created using iconPath=', iconPath || 'none');
  } catch (e) {
    LOG('createTray error', e && e.message);
  }
  return tray;
}

function createWindow() {
  selectedExportDirectories.clear();
  selectedExportSessionKey = getExportSessionKey();
  windowState = loadWindowState();
  const display = screen.getPrimaryDisplay();
  const bounds = display && display.workArea ? display.workArea : { x:0, y:0, width: 1600, height: 900 };
  const desired = {
    x: (typeof windowState.x === 'number') ? windowState.x : undefined,
    y: (typeof windowState.y === 'number') ? windowState.y : undefined,
    width: Math.max(900, Math.min(windowState.width || 1200, bounds.width)),
    height: Math.max(600, Math.min(windowState.height || 800, bounds.height)),
  };
  // Validate position within any display
  const displays = screen.getAllDisplays();
  const isVisibleOnSomeDisplay = (x, y) => displays.some(d => {
    const a = d.workArea; return x >= a.x && y >= a.y && x < a.x + a.width && y < a.y + a.height;
  });
  const position = (desired.x != null && desired.y != null && isVisibleOnSomeDisplay(desired.x, desired.y))
    ? { x: desired.x, y: desired.y }
    : {};

  // Find icon for the window
  const iconCandidates = [
    path.join(process.resourcesPath || __dirname, 'assets', 'icon.png'),
    path.join(process.resourcesPath || __dirname, 'build', 'icon.png'),
    path.join(process.resourcesPath || __dirname, 'app.asar.unpacked', 'assets', 'icon.png'),
    path.join(__dirname, 'assets', 'icon.png'),
    path.join(__dirname, 'build', 'icon.png')
  ];
  const iconPath = iconCandidates.find(p => fs.existsSync(p));
  const windowIcon = iconPath ? nativeImage.createFromPath(iconPath) : undefined;

  mainWindow = new BrowserWindow({
    ...position,
    width: desired.width,
    height: desired.height,
    minWidth: 900,
    minHeight: 600,
    show: false,
    frame: false,
    icon: windowIcon, // Add icon for Linux desktop
    backgroundColor: '#000000', // Ensure background matches dark theme to avoid blue flashes
    // titleBarStyle: 'hidden', // Removed to prevent conflict with frame: false on Windows
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'electron-preload.js'),
      additionalArguments: enablePiFilmLab ? ['--fg-pi-filmlab'] : [],
      webSecurity: true,
    },
  });

  // Content Security Policy.
  // Previously the app DELETED all CSP headers to allow external resources
  // (maps, globe textures, geocoding). Instead we now SET a permissive-but-
  // present policy: it keeps everything the app needs (inline scripts/styles,
  // arbitrary image/connect sources for map tiles & geocoding) while closing
  // the most dangerous vectors (plugins/embeds, base-uri tampering, framing).
  const fgCsp = [
    "default-src 'self' 'unsafe-inline' data: blob:",
    "img-src * data: blob: file:",
    "connect-src * data: blob:",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline' https:",
    "font-src * data:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...details.responseHeaders };
    responseHeaders['Content-Security-Policy'] = [fgCsp];
    // Drop any conflicting variants coming from upstream
    delete responseHeaders['content-security-policy'];
    delete responseHeaders['x-content-security-policy'];
    delete responseHeaders['X-Content-Security-Policy'];
    callback({ responseHeaders });
  });

  // Attach the account bearer token to same-origin API subresource requests.
  // fetch/XHR already carry it via the renderer; this covers <img>/<video>/
  // CSS media loads, which cannot set headers themselves. The token never
  // leaves the configured API origin.
  mainWindow.webContents.session.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    try {
      const setupTarget = new URL(details.url);
      if (managedSetupToken && serverProcess && details.webContentsId === mainWindow.webContents.id &&
          ((appConfig && appConfig.serverMode) || 'local') === 'local' &&
          setupTarget.origin === `http://127.0.0.1:${loopbackHttpPort()}` && ['/api/auth/setup', '/api/auth/status'].includes(setupTarget.pathname)) {
        requestHeaders['X-FG-Setup-Token'] = managedSetupToken;
      }
      if (rendererAuthToken) {
        const target = new URL(details.url);
        const mode = (appConfig && appConfig.serverMode) || 'local';
        const apiBase = mode === 'local'
          ? `http://127.0.0.1:${loopbackHttpPort()}`
          : (appConfig.apiBase || `http://127.0.0.1:${loopbackHttpPort()}`);
        if (mayAttachSession(target.href, rendererAuthBase, apiBase)) {
          requestHeaders.Authorization = `Bearer ${rendererAuthToken}`;
        }
      }
    } catch (_) { /* keep request untouched */ }
    callback({ requestHeaders });
  });

  ipcMain.handle('window-minimize', () => mainWindow?.minimize());
  ipcMain.handle('window-maximize', () => {
    if (mainWindow?.isMaximized()) mainWindow.unmaximize();
    else mainWindow?.maximize();
  });
  // Change close to hide (minimize-to-tray behavior)
  ipcMain.handle('window-close', () => {
    if (mainWindow) {
      mainWindow.hide();
    }
  });
  // Save As dialog for FilmLab
  ipcMain.handle('filmlab-save-as', async (event, { defaultName, bytes }) => {
    try {
      if (!mainWindow || event.sender !== mainWindow.webContents) return { ok: false, error: 'invalid_sender' };
      const suffix = path.extname(defaultName).slice(1).toLowerCase();
      const extensions = ['tif', 'tiff'].includes(suffix) ? ['tif', 'tiff']
        : ['jpg', 'jpeg'].includes(suffix) ? ['jpg', 'jpeg']
        : /^[a-z0-9]+$/.test(suffix) ? [suffix] : [];
      const res = await dialog.showSaveDialog(mainWindow, {
        title: '保存处理结果',
        defaultPath: defaultName,
        filters: extensions.length ? [{ name: suffix.toUpperCase(), extensions }] : []
      });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      if (extensions.length && !extensions.includes(path.extname(res.filePath).slice(1).toLowerCase())) {
        return { ok: false, error: `请选择 .${extensions[0]} 扩展名` };
      }
      await fs.promises.writeFile(res.filePath, Buffer.from(bytes));
      return { ok: true, filePath: res.filePath };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  ipcMain.handle('filmlab-pick-export-dir', async (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return null;
    const scope = getExportSessionKey();
    const res = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths?.[0]) return null;
    const selected = await fs.promises.realpath(res.filePaths[0]);
    if (scope !== getExportSessionKey()) return null;
    syncExportDirectorySession();
    selectedExportDirectories.add(selected);
    return selected;
  });
  ipcMain.handle('filmlab-download-photo', (event, payload) => desktopDownloadExport.download(event, payload));
  ipcMain.handle('filmlab-cancel-download', (event, downloadId) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    return desktopDownloadExport.cancel(downloadId);
  });
  ipcMain.handle('filmlab-write-export', (event, payload) => desktopRenderExport.write(event, payload));
  ipcMain.handle('filmlab-cancel-export', (event, operationId) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    return desktopRenderExport.cancel(operationId);
  });
  // Provide explicit exit IPC if needed later
  ipcMain.handle('app-exit', async () => { isQuitting = true; await stopServer(); app.quit(); });

  // debug helpers and logging
  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.webContents.on('did-fail-load', (e, errorCode, errorDescription, validatedURL) => {
    LOG('did-fail-load', errorCode, errorDescription, validatedURL);
  });

  // ============================================================================
  // Renderer Crash Recovery — 自动恢复，防止永久黑屏
  // ============================================================================
  mainWindow.webContents.on('crashed', (event, killed) => {
    LOG('renderer crashed, killed=', killed);
    // 自动重新加载页面以恢复 UI
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        LOG('renderer crash recovery: reloading...');
        mainWindow.reload();
      }
    }, 1000);
  });

  // render-process-gone (Electron 12+) — 更详细的渲染进程终止信息
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    LOG('render-process-gone reason=', details.reason, 'exitCode=', details.exitCode);
    if (details.reason !== 'clean-exit') {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          LOG('render-process-gone recovery: reloading...');
          mainWindow.reload();
        }
      }, 1500);
    }
  });

  // 窗口无响应处理
  mainWindow.on('unresponsive', () => {
    LOG('window unresponsive');
  });
  mainWindow.on('responsive', () => {
    LOG('window responsive again');
  });

  mainWindow.webContents.on('dom-ready', () => {
    LOG('dom-ready url=', mainWindow.webContents.getURL());
  });

  const showAndLog = () => {
    mainWindow.once('ready-to-show', () => {
      mainWindow.show();
    });
  };

  // Intercept close to hide instead of quit
  mainWindow.on('close', (e) => {
    if (isQuitting) return;
    e.preventDefault();
    saveWindowState(mainWindow);
    mainWindow.hide();
    createTray();
  });

  mainWindow.on('move', () => saveWindowState(mainWindow));
  mainWindow.on('resize', () => saveWindowState(mainWindow));
  mainWindow.on('maximize', () => saveWindowState(mainWindow));
  mainWindow.on('unmaximize', () => saveWindowState(mainWindow));

  if (isDev) {
    // dev server
    const devUrl = 'http://localhost:3000';
    mainWindow.loadURL(devUrl).then(showAndLog).catch(err => {
      LOG('loadURL dev failed', err && err.message);
    });
    return;
  }

  // production: static files packaged in resources
  // When packaged by electron-builder, resources are under process.resourcesPath (app.asar or resources/app.asar)
  const indexHtmlCandidates = [
    path.join(process.resourcesPath || process.cwd(), 'client', 'build', 'index.html'),
    path.join(__dirname, 'client', 'build', 'index.html'), // fallback
  ];

  const indexHtml = indexHtmlCandidates.find(p => fs.existsSync(p));
  if (!indexHtml) {
    const p = indexHtmlCandidates.join(' | ');
    LOG('index.html not found. candidates=', p);
    dialog.showErrorBox('启动失败', `找不到前端资源 (index.html)。查阅日志：${path.join(app.getPath('userData'), 'electron-main.log')}`);
    return;
  }

  // If app needs backend API, ensure server is started and ready before loading UI
  // In remote/hybrid mode, we connect to external server and do NOT start local backend
  const serverMode = appConfig.serverMode || 'local';
  const needsLocalBackend = serverMode === 'local'; // Only start local server in 'local' mode
  
  LOG('createWindow: serverMode=', serverMode, 'needsLocalBackend=', needsLocalBackend);

  (async () => {
    try {
      if (needsLocalBackend) {
        await startServer();
        // SERVER_HTTP_PORT marker arrives in a stdout chunk right after
        // SERVER_PORT; give it a moment so loopbackHttpPort() is correct.
        await new Promise(r => setTimeout(r, 300));
        const apiHealthUrl = `http://127.0.0.1:${loopbackHttpPort()}/api/auth/status`;
        LOG('waiting for backend', apiHealthUrl);
        // wait for backend up (15s), if no health endpoint change to a reachable endpoint
        await waitForUrl(apiHealthUrl, 15000).catch(() => {
          LOG('backend did not respond in time; continuing to load UI anyway');
        });
      } else {
        LOG('createWindow: Skipping local backend (remote/hybrid mode)');
        // In hybrid/remote mode, optionally verify remote server is reachable
        const remoteApiBase = appConfig.apiBase;
        if (remoteApiBase) {
          LOG('createWindow: Remote API base configured:', remoteApiBase);
          const remoteHealthUrl = `${remoteApiBase}/api/auth/status`;
          const remoteUp = await waitForUrl(remoteHealthUrl, 5000).catch(() => false);
          if (!remoteUp) {
            LOG('createWindow: Remote server not reachable, UI may not work properly');
          }
        }
      }
    } catch (e) {
      LOG('error while waiting backend', e && e.message);
    }

    mainWindow.loadFile(indexHtml).then(showAndLog).catch(err => {
      LOG('loadFile failed', err && err.message);
      dialog.showErrorBox('加载前端失败', `loadFile 失败: ${err && err.message}\n请检查 ${indexHtml}`);
    });
    if (windowState && windowState.isMaximized) {
      try { mainWindow.maximize(); } catch (_) {}
    }
  })();
}

// --- GPU Worker (Offscreen hidden window) ---
async function ensureGpuWindow() {
  if (gpuWindow && !gpuWindow.isDestroyed()) return gpuWindow;
  // Security: sandboxed renderer. nodeIntegration:false + contextIsolation:true
  // + sandbox:true prevent a compromised renderer (WebGL driver bug, dependency
  // supply-chain attack) from reaching Node.js / filesystem / shell. All IPC
  // goes through the minimal gpu-preload.js surface (window.__gpu.onRun /
  // sendResult). The renderer bundle (gpu-renderer.bundle.js) has shared GLSL
  // + WB gain modules baked in by build.js, so require() is unnecessary.
  const gpuPreloadPath = path.join(__dirname, 'electron-gpu', 'gpu-preload.js');
  gpuWindow = new BrowserWindow({
    width: 320,
    height: 240,
    show: false,
    frame: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: gpuPreloadPath,
      backgroundThrottling: false,
    },
  });
  const gpuHtmlCandidates = [
    path.join(process.resourcesPath || __dirname, 'electron-gpu', 'gpu.html'),
    path.join(__dirname, 'electron-gpu', 'gpu.html'),
    path.join(app.getAppPath ? app.getAppPath() : __dirname, 'electron-gpu', 'gpu.html'),
    path.join(process.cwd(), 'electron-gpu', 'gpu.html'),
    path.resolve('electron-gpu', 'gpu.html')
  ];
  const gpuHtml = gpuHtmlCandidates.find(p => fs.existsSync(p));
  if (!gpuHtml) {
    LOG('gpu.html not found, candidates=', gpuHtmlCandidates.join(' | '));
    throw new Error('GPU worker UI not found');
  }
  await gpuWindow.loadFile(gpuHtml).catch(e => LOG('gpuWindow loadFile error', e && e.message));
  gpuWindow.on('closed', () => { gpuWindow = null; });
  return gpuWindow;
}

ipcMain.handle('filmlab-gpu:process', async (_e, payload) => {
  // Older renderers sent previews to the publishing IPC. Fail closed before
  // fetching, creating an export directory or queuing a GPU job.
  if (payload?.previewMode) return { ok: false, error: 'use_read_only_preview' };
  if (payload?.outputDir) return { ok: false, error: 'use_render_only_export' };
  if (clientOnly && !payload?.imageBytes && /\.tiff?$/i.test(String(payload?.imageUrl || '').split(/[?#]/, 1)[0])) {
    return { ok: false, error: 'tiff_not_supported_no_sharp' };
  }
  const jobId = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  await ensureGpuWindow();

  // Helper to fetch a URL into a Buffer
  const fetchBuffer = (url, authToken) => new Promise((resolve, reject) => {
    try {
      const mod = url.startsWith('https') ? https : http;
      const req = mod.get(url, {
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {}
      }, (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('error', reject);
      req.setTimeout(20000, () => { req.destroy(); reject(new Error('timeout')); });
    } catch (e) { reject(e); }
  });

  // Prepare image data (either provided directly or fetched from URL)
  let imageBuffer = payload && payload.imageBytes ? Buffer.from(payload.imageBytes) : null;
  let mime = (payload && payload.mime) || 'image/jpeg';
  if (!imageBuffer && payload && payload.imageUrl) {
    try {
      // Normalize localhost to IPv4 to avoid ::1 resolution on Windows/Node
      let fetchUrl = String(payload.imageUrl || '');
      fetchUrl = fetchUrl.replace('://localhost', '://127.0.0.1').replace('://[::1]', '://127.0.0.1');
      // SECURITY: only allow fetching from loopback or the configured API host.
      // Prevents a compromised renderer from using the GPU worker as an SSRF
      // proxy to arbitrary external hosts.
      const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1']);
      try {
        const apiBaseHost = appConfig && appConfig.apiBase ? new URL(appConfig.apiBase).hostname : null;
        if (apiBaseHost) allowedHosts.add(apiBaseHost);
      } catch (_) { /* ignore */ }
      const reqHost = (() => { try { return new URL(fetchUrl).hostname; } catch (_) { return null; } })();
      if (!reqHost || !allowedHosts.has(reqHost)) {
        return { ok: false, error: 'image_url_host_not_allowed' };
      }
      imageBuffer = await fetchBuffer(fetchUrl, payload && payload.authToken);
      // rudimentary mime by extension (robust check)
      try {
        // Try to parse as URL to handle query params and case sensitivity
        const u = new URL(fetchUrl);
        const ext = path.extname(u.pathname).toLowerCase();
        if (ext === '.png') mime = 'image/png';
        else if (ext === '.bmp') mime = 'image/bmp';
        else if (ext === '.webp') mime = 'image/webp';
        else mime = 'image/jpeg';
      } catch (e) {
        // Fallback for non-URL strings
        const lower = fetchUrl.toLowerCase();
        if (lower.endsWith('.png')) mime = 'image/png';
        else if (lower.endsWith('.bmp')) mime = 'image/bmp';
        else if (lower.endsWith('.webp')) mime = 'image/webp';
        else mime = 'image/jpeg';
      }
    } catch (e) {
      return { ok:false, error: 'fetch_failed: ' + (e && e.message) };
    }
  }

  if (!imageBuffer) {
    return { ok:false, error:'no_image_data' };
  }

  // Check for TIFF and convert if necessary (Browser/GPU cannot decode TIFF)
  const isTiff = (buf) => {
    if (!buf || buf.length < 4) return false;
    // Little endian II*. (49 49 2A 00) or Big endian MM.* (4D 4D 00 2A)
    return (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2A && buf[3] === 0x00) ||
           (buf[0] === 0x4D && buf[1] === 0x4D && buf[2] === 0x00 && buf[3] === 0x2A);
  };

  let rawWidth = 0;
  let rawHeight = 0;
  let rawFormat = null;

  if (isTiff(imageBuffer)) {
    try {
      const decode = getTiffDecoder();
      if (!decode) return { ok:false, error: 'tiff_not_supported_no_sharp' };
      const { data, info } = await decode(imageBuffer);
      imageBuffer = data;
      rawWidth = info.width;
      rawHeight = info.height;
      rawFormat = 'rgba';
      mime = 'application/octet-stream';
    } catch (e) {
      return { ok:false, error: 'tiff_conversion_failed: ' + e.message };
    }
  }

  return new Promise((resolve) => {
    gpuJobs.set(jobId, {
      resolve,
      meta: {
        photoId: payload && payload.photoId,
        authToken: payload && payload.authToken,
        apiBase: payload && payload.apiBase,
        renderOnly: payload && payload.renderOnly === true,
        exclusive: payload && payload.exclusive,
        outputDir: payload && payload.outputDir,
        outputFileName: payload && payload.outputFileName,
      }
    });
    try {
      gpuWindow.webContents.send('filmlab-gpu:run', { 
        jobId, 
        params: payload && payload.params, 
        image: { 
          bytes: imageBuffer, 
          mime,
          width: rawWidth,
          height: rawHeight,
          format: rawFormat
        } 
      });
      // add timeout safety
      setTimeout(() => {
        if (gpuJobs.has(jobId)) {
          gpuJobs.delete(jobId);
          resolve({ ok:false, error:'gpu_timeout' });
        }
      }, 30000);
    } catch (err) {
      gpuJobs.delete(jobId);
      resolve({ ok:false, error: (err && err.message) || String(err) });
    }
  });
});

// Robust multipart upload helper to avoid fetch/FormData quirks in Node environment
const uploadBuffer = (url, buffer, filename, authToken) => {
  return new Promise((resolve, reject) => {
    LOG('[uploadBuffer] Start upload to', url, 'size=', buffer.length);
    const { URL } = require('url');
    const target = new URL(url);
    const boundary = '----ElectronMultipartBoundary' + Math.random().toString(36).slice(2);
    const httpMod = target.protocol === 'https:' ? require('https') : require('http');
    
    const header = `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${filename}"\r\nContent-Type: image/jpeg\r\n\r\n`;
    const footer = `\r\n--${boundary}--\r\n`;
    
    const options = {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': Buffer.byteLength(header) + buffer.length + Buffer.byteLength(footer),
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
      }
    };
    
    LOG('[uploadBuffer] Request options:', { ...options, headers: { ...options.headers, ...(authToken ? { Authorization: '[redacted]' } : {}) } });
    
    const req = httpMod.request(target, options, (res) => {
      res.on('error', reject);
      LOG('[uploadBuffer] Response status:', res.statusCode);
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        LOG('[uploadBuffer] Response body:', body.substring(0, 200));
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { 
            const json = JSON.parse(body);
            LOG('[uploadBuffer] Success:', JSON.stringify(json));
            resolve(json);
          } catch(e) { 
            LOG('[uploadBuffer] Non-JSON response, treating as success');
            resolve({ ok: true, text: body }); 
          }
        } else {
          const err = new Error(`HTTP ${res.statusCode}: ${body}`);
          LOG('[uploadBuffer] Error:', err.message);
          reject(err);
        }
      });
    });
    
    req.setTimeout(180000, () => req.destroy(new Error('Upload timed out')));
    req.on('error', (e) => {
      LOG('[uploadBuffer] Request error:', e.message);
      reject(e);
    });
    
    req.write(header);
    req.write(buffer);
    req.write(footer);
    req.end();
  });
};

// Receive results from gpu renderer
const { ipcMain: _ipcMainAlias } = require('electron');
_ipcMainAlias.on('filmlab-gpu:result', async (_e, result) => {
  const { jobId } = result || {};
  LOG('[GPU-RESULT] Received result for jobId:', jobId, 'ok:', result && result.ok);
  const entry = jobId && gpuJobs.get(jobId);
  if (!entry) {
    LOG('[GPU-RESULT] No job entry found for', jobId);
    return;
  }
  const done = entry.resolve;
  const meta = (entry && entry.meta) || {};
  gpuJobs.delete(jobId);
  try {
    if (!result || !result.ok) {
      LOG('[GPU-RESULT] Result not ok:', result && result.error);
      return done(result);
    }
    const buf = result.jpegBytes ? Buffer.from(result.jpegBytes) : null;
    if (!buf) {
      LOG('[GPU-RESULT] No jpegBytes in result');
      return done({ ok:false, error:'no_jpeg_bytes' });
    }
    LOG('[GPU-RESULT] JPEG buffer size:', buf.length);

    if (meta.renderOnly) {
      if (!appConfig || Object.keys(appConfig).length === 0) appConfig = loadConfig();
      const mode = appConfig.serverMode || 'local';
      const API_BASE = mode === 'local'
        ? `http://127.0.0.1:${loopbackHttpPort()}`
        : (appConfig.apiBase || `http://127.0.0.1:${loopbackHttpPort()}`);
      if (normalizeApiBase(meta.apiBase) !== normalizeApiBase(API_BASE) ||
          normalizeApiBase(meta.apiBase) !== rendererAuthBase || meta.authToken !== rendererAuthToken) {
        return done({ ok: false, error: 'session_changed' });
      }
      return done(createRenderOnlyResult(result));
    }

    // If we have a target photoId, upload to backend to ingest into roll storage
    const photoId = meta.photoId;
    if (photoId) {
      LOG('[GPU-RESULT] Uploading to backend for photoId:', photoId);
      try {
        // Ensure config is loaded to determine correct API_BASE
        if (!appConfig || Object.keys(appConfig).length === 0) appConfig = loadConfig();
        
        const mode = appConfig.serverMode || 'local';
        const API_BASE = (mode === 'local') 
          ? `http://127.0.0.1:${loopbackHttpPort()}`
          : (appConfig.apiBase || `http://127.0.0.1:${loopbackHttpPort()}`);
          
        if (meta.apiBase && (normalizeApiBase(meta.apiBase) !== normalizeApiBase(API_BASE) || normalizeApiBase(meta.apiBase) !== rendererAuthBase || meta.authToken !== rendererAuthToken)) {
          return done({ ok: false, error: 'session_changed' });
        }
        LOG('[GPU-RESULT] Using API_BASE:', API_BASE);

        // Use robust upload instead of fetch+FormData
        const data = await uploadBuffer(
          `${API_BASE}/api/photos/${photoId}/ingest-positive`,
          buf,
          'gpu_export.jpg',
          meta.authToken,
        );
        
        LOG('[GPU-RESULT] Backend response:', JSON.stringify(data));
        if (data && (data.ok || data.photo)) {
          // Use absolute path for showInFolder, fall back to relative path
          const filePath = data.positive_abs_path || data.positive_rel_path;
          LOG('[GPU-RESULT] Upload successful, filePath:', filePath);
          // Unified result shape (matches CpuRenderService.localCpuExport):
          //   { ok, source, stored, photo, filePath, width, height }
          return done({
            ok: true,
            source: 'local-gpu',         // unified: matches ComputeService convention
            stored: true,                 // uploaded to backend storage
            photo: data.photo || null,
            filePath,
            width: result.width,          // GPU renderer reported dimensions
            height: result.height,
          });
        } else {
           // If backend returned error, propagate it
           LOG('[GPU-RESULT] Backend returned error:', data.error);
           return done({ ok: false, error: data.error || 'backend_ingest_failed' });
        }
      } catch (e) {
        // If network error, return error
        LOG('[GPU-RESULT] Backend connection error:', e.message);
        return done({ ok: false, error: 'backend_connect_failed: ' + e.message });
      }
    }

    // Fallback: write to userData/gpu-exports (no backend upload)
    LOG('[GPU-RESULT] No photoId, writing to local export folder');
    const outName = `gpu_${Date.now()}.jpg`;
    const outDir = path.join(app.getPath('userData'), 'gpu-exports');
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, outName);
    LOG('[GPU-RESULT] Writing to:', outPath);
    fs.writeFile(outPath, buf, (err) => {
      if (err) {
        LOG('[GPU-RESULT] Write error:', err.message);
        return done({ ok:false, error: err.message });
      }
      LOG('[GPU-RESULT] Write successful');
      // Unified result shape (matches CpuRenderService.localCpuExport):
      //   { ok, source, stored, filePath, width, height }
      done({
        ok: true,
        source: 'local-gpu',           // unified: matches ComputeService convention
        stored: false,                  // written to local disk, not backend
        filePath: outPath,
        width: result.width,
        height: result.height,
      });
    });
  } catch (e) {
    LOG('[GPU-RESULT] Exception:', e.message);
    done({ ok:false, error: e && e.message });
  }
});

// --- Simple config persistence ---
const CONFIG_PATH = () => path.join(app.getPath('userData'), 'config.json');
function loadConfig() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(CONFIG_PATH(), 'utf-8')) || {}; } catch {}
  if (!clientOnly) return saved;
  return { ...saved, serverMode: saved.serverMode === 'hybrid' ? 'hybrid' : 'remote',
    apiBase: saved.apiBase || packageInfo.filmgalleryDefaultApiBase || 'https://filmgallery.cloud' };
}
function saveConfig(next) {
  appConfig = { ...(appConfig||{}), ...(next||{}) };
  // Remove null values to keep config clean
  Object.keys(appConfig).forEach(key => {
    if (appConfig[key] === null || appConfig[key] === undefined) {
      delete appConfig[key];
    }
  });
  LOG('saveConfig: updated appConfig=', JSON.stringify(appConfig));
  try { fs.writeFileSync(CONFIG_PATH(), JSON.stringify(appConfig, null, 2)); } catch(e) { LOG('saveConfig error', e && e.message); }
}

// Default API base for full version (embedded server)
const DEFAULT_API_BASE = 'http://127.0.0.1:4000';

// IPC handlers for dynamic port retrieval
// Synchronous handler for preload script initialization
ipcMain.on('get-server-port-sync', (event) => {
  LOG('get-server-port-sync: returning', loopbackHttpPort());
  event.returnValue = loopbackHttpPort();
});

ipcMain.on('config-get-server-mode-sync', (event) => {
  if (!appConfig || Object.keys(appConfig).length === 0) appConfig = loadConfig();
  event.returnValue = appConfig.serverMode || 'local';
});

// Renderer pushes the current account session token here (login/logout/start)
ipcMain.on('auth-token', (event, session) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  const base = normalizeApiBase(session?.apiBase);
  rendererAuthToken = base && typeof session?.token === 'string' ? session.token : null;
  rendererAuthBase = rendererAuthToken ? base : null;
  syncExportDirectorySession();
});

// Async handler for runtime port retrieval
ipcMain.handle('get-server-port', () => {
  return loopbackHttpPort();
});

// Get full API base URL with dynamic port
ipcMain.handle('get-api-base-dynamic', () => {
  return `http://127.0.0.1:${loopbackHttpPort()}`;
});

// IPC for API_BASE configuration (used by client-only mode)
// Synchronous handler for preload script initialization
ipcMain.on('config-get-api-base-sync', (event) => {
  // Load config early if not loaded yet
  if (!appConfig || Object.keys(appConfig).length === 0) {
    appConfig = loadConfig();
  }
  // In local mode, always use dynamic port (ignore saved apiBase)
  // Only use saved apiBase for remote/hybrid modes
  const mode = appConfig.serverMode || 'local';
  let apiBase;
  if (mode === 'local') {
    // Local mode: always use dynamic port from embedded server
    apiBase = `http://127.0.0.1:${loopbackHttpPort()}`;
  } else {
    // Remote/Hybrid mode: use saved apiBase or fallback to local port
    apiBase = appConfig.apiBase || `http://127.0.0.1:${loopbackHttpPort()}`;
  }
  LOG('config-get-api-base-sync: mode=' + mode + ', returning', apiBase);
  event.returnValue = apiBase;
});

// Async handlers for runtime API_BASE get/set
ipcMain.handle('config-get-api-base', () => {
  const mode = appConfig.serverMode || 'local';
  if (mode === 'local') {
    return `http://127.0.0.1:${loopbackHttpPort()}`;
  }
  return appConfig.apiBase || `http://127.0.0.1:${loopbackHttpPort()}`;
});

ipcMain.handle('config-set-api-base', async (e, url) => {
  if (!url || typeof url !== 'string') {
    return { ok: false, error: 'invalid_url' };
  }
  const trimmed = url.trim();
  // SECURITY: only allow well-formed http(s) URLs to prevent scheme-injection
  // (e.g. javascript:/data:/file:) that could redirect API traffic.
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, error: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'unsupported_scheme' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'invalid_host' };
  }
  rendererAuthToken = null;
  rendererAuthBase = null;
  syncExportDirectorySession();
  saveConfig({ apiBase: trimmed });
  LOG('config-set-api-base: saved', trimmed);
  return { ok: true, apiBase: trimmed };
});

// Set server mode (local/remote/hybrid)
ipcMain.handle('config-set-server-mode', async (e, mode, options = {}) => {
  if ((clientOnly && mode === 'local') || !['local', 'remote', 'hybrid'].includes(mode)) {
    return { ok: false, error: 'invalid_mode' };
  }
  const update = { 
    serverMode: mode,
    useLocalCompute: mode === 'hybrid' ? true : (options.useLocalCompute || false)
  };
  if (mode === 'local') {
    // Clear apiBase when switching to local mode to avoid port mismatch
    update.apiBase = null;
  } else if (options.remoteUrl) {
    update.apiBase = options.remoteUrl.trim();
  }
  rendererAuthToken = null;
  rendererAuthBase = null;
  syncExportDirectorySession();
  saveConfig(update);
  LOG('config-set-server-mode: saved', mode, JSON.stringify(options));
  return { ok: true, config: appConfig };
});

// Get server mode
ipcMain.handle('config-get-server-mode', () => {
  const mode = appConfig.serverMode || 'local';
  let apiBase;
  if (mode === 'local') {
    // Local mode: always use dynamic port
    apiBase = `http://127.0.0.1:${loopbackHttpPort()}`;
  } else {
    // Remote/Hybrid mode: use saved apiBase or fallback
    apiBase = appConfig.apiBase || `http://127.0.0.1:${loopbackHttpPort()}`;
  }
  return {
    mode: mode,
    useLocalCompute: !!appConfig.useLocalCompute,
    apiBase: apiBase
  };
});

// IPC for settings
ipcMain.handle('config-get', () => appConfig);
ipcMain.handle('pick-uploads-root', async () => {
  const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory']});
  if (res.canceled || !res.filePaths || !res.filePaths[0]) return null;
  return res.filePaths[0];
});
ipcMain.handle('config-set-uploads-root', async (e, dir) => {
  if (!dir || typeof dir !== 'string') return { ok:false, error:'invalid_dir' };
  saveConfig({ uploadsRoot: dir });
  // restart backend server with new env so static mounts change
  await stopServer();
  await new Promise(r => setTimeout(r, 1000)); // wait for port release
  await startServer(true); // force restart to apply new config
  return { ok:true, config: appConfig };
});

ipcMain.handle('pick-data-root', async () => {
  const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory']});
  if (res.canceled || !res.filePaths || !res.filePaths[0]) return null;
  return res.filePaths[0];
});
ipcMain.handle('config-set-data-root', async (e, dir) => {
  if (!dir || typeof dir !== 'string') return { ok:false, error:'invalid_dir' };
  saveConfig({ dataRoot: dir });
  // restart backend server with new env
  await stopServer();
  await new Promise(r => setTimeout(r, 1000)); // wait for port release
  await startServer(true); // force restart to apply new config
  return { ok:true, config: appConfig };
});

ipcMain.handle('config-set-write-through', async (e, flag) => {
  const enabled = !!flag;
  saveConfig({ writeThrough: enabled });
  await stopServer();
  await new Promise(r => setTimeout(r, 1000)); // wait for port release
  await startServer(true); // force restart to apply new config
  return { ok:true, config: appConfig };
});

// Leave Chromium's certificate verification enabled. Public/remote access
// must terminate at a tunnel or reverse proxy with a trusted certificate.
// The embedded self-signed certificate remains available for local/rollback
// access and is never silently trusted for remote connections.

app.on('ready', async () => {
  LOG('app ready, isDev=', isDev);
  appConfig = loadConfig();
  
  const serverMode = appConfig.serverMode || 'local';
  LOG('app ready: serverMode=', serverMode);
  
  createWindow();
  createTray();
  
  // Only start backend in 'local' mode
  // In remote/hybrid mode, we connect to external server
  if (serverMode === 'local') {
    try {
      startServer();
    } catch (e) {
      LOG('startServer on ready failed', e && e.message);
    }
  } else {
    LOG('app ready: Skipping local backend (serverMode=' + serverMode + ')');
  }
});

app.on('window-all-closed', async () => {
  // Do not quit if tray exists (keep backend alive)
  if (!tray) {
    await stopServer();
    if (process.platform !== 'darwin') app.quit();
  }
});

app.on('before-quit', async (e) => {
  if (!isQuitting) {
    e.preventDefault();
    isQuitting = true;
    
    // Close GPU window if exists
    if (gpuWindow && !gpuWindow.isDestroyed()) {
      try { gpuWindow.close(); } catch (err) {}
    }
    
    await stopServer();
    app.quit();
  }
});

app.on('activate', () => {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }
});
