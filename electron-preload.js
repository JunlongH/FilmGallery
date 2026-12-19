// electron-preload.js
const { contextBridge, ipcRenderer, shell } = require('electron');

// Default API base for full version (embedded server)
const DEFAULT_PORT = 4000;
const DEFAULT_API_BASE = `http://127.0.0.1:${DEFAULT_PORT}`;

// Get dynamic server port synchronously during preload initialization
let serverPort = DEFAULT_PORT;
try {
  const port = ipcRenderer.sendSync('get-server-port-sync');
  if (port && typeof port === 'number' && port > 0) {
    serverPort = port;
  }
} catch (e) {
  console.warn('[Preload] Failed to get server port, using default:', e);
}

// Load API_BASE from saved config synchronously before exposing to renderer
// This ensures that if user configured a remote server, we use it from startup
let savedApiBase = `http://127.0.0.1:${serverPort}`; // use dynamic port
try {
  // Get config synchronously during preload initialization
  const result = ipcRenderer.sendSync('config-get-api-base-sync');
  // Only use result if it's a valid non-empty string
  if (result && typeof result === 'string' && result.trim()) {
    savedApiBase = result.trim();
  }
} catch (e) {
  console.warn('[Preload] Failed to load API_BASE from config, using default:', e);
}

let serverMode = 'local';
try {
  const mode = ipcRenderer.sendSync('config-get-server-mode-sync');
  if (typeof mode === 'string' && ['local', 'remote', 'hybrid'].includes(mode)) serverMode = mode;
} catch (e) {
  console.warn('[Preload] Failed to load server mode, using local:', e);
}

const piFilmLabMode = process.argv.includes('--fg-pi-filmlab') ? ipcRenderer.sendSync('pi-filmlab:mode') : null;

contextBridge.exposeInMainWorld('__electron', {
  ...(piFilmLabMode ? {
    piFilmLabMode,
    piFilmLabRecipes: payload => ipcRenderer.invoke('pi-filmlab:recipes', payload),
    cancelPiFilmLabRecipes: requestId => ipcRenderer.invoke('pi-filmlab:cancel', requestId),
  } : {}),
  platform: process.platform,
  // Dynamic server port (for display in UI)
  SERVER_PORT: serverPort,
  // Use saved config, or env override, or dynamic port
  API_BASE: process.env.ELECTRON_API_BASE || savedApiBase || `http://127.0.0.1:${serverPort}`, 
  serverMode,
  
  // Expose method to get current server port
  getServerPort: () => ipcRenderer.invoke('get-server-port'),
  // Expose method to change API BASE at runtime (reload required)
  setApiBase: (url) => ipcRenderer.invoke('config-set-api-base', url),
  getApiBase: () => ipcRenderer.invoke('config-get-api-base'),
  
  // Server mode configuration (local/remote/hybrid)
  setServerMode: (mode, options) => ipcRenderer.invoke('config-set-server-mode', mode, options),
  getServerMode: () => ipcRenderer.invoke('config-get-server-mode'),
  selectDirectory: () => ipcRenderer.invoke('filmlab-pick-export-dir'),
  filmlabWriteExport: (payload) => ipcRenderer.invoke('filmlab-write-export', payload),
  filmlabCancelExport: (operationId) => ipcRenderer.invoke('filmlab-cancel-export', operationId),
  filmlabDownloadPhoto: (payload) => ipcRenderer.invoke('filmlab-download-photo', payload),
  filmlabCancelDownload: (downloadId) => ipcRenderer.invoke('filmlab-cancel-download', downloadId),

  minimize: () => ipcRenderer.invoke('window-minimize'),

  maximize: () => ipcRenderer.invoke('window-maximize'),
  close: () => ipcRenderer.invoke('window-close'),
  // Settings/config
  getConfig: () => ipcRenderer.invoke('config-get'),
  // Renderer → main: current account session token (for media request auth)
  setAuthToken: (token, apiBase) => ipcRenderer.send('auth-token', { token: token || null, apiBase }),
  pickUploadsRoot: () => ipcRenderer.invoke('pick-uploads-root'),
  setUploadsRoot: (dir) => ipcRenderer.invoke('config-set-uploads-root', dir),
  pickDataRoot: () => ipcRenderer.invoke('pick-data-root'),
  setDataRoot: (dir) => ipcRenderer.invoke('config-set-data-root', dir),
  setWriteThrough: (flag) => ipcRenderer.invoke('config-set-write-through', flag),
  // FilmLab GPU processing (offscreen worker)
  filmlabGpuProcess: (payload) => ipcRenderer.invoke('filmlab-gpu:process', payload),
  filmLabSaveAs: ({ bytes, defaultName }) => ipcRenderer.invoke('filmlab-save-as', { defaultName, bytes }),
  showInFolder: (filePath) => { try { if (filePath) shell.showItemInFolder(filePath); } catch(_){} }
});
