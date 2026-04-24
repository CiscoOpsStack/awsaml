const path = require('node:path');
const { execSync } = require('node:child_process');
const {
  app,
  BrowserWindow,
  ipcMain,
  nativeTheme,
  clipboard,
} = require('electron');
const log = require('electron-log');
const { app: Server } = require('./api/server');
const { loadTouchBar } = require('./touchbar');
const protocol = require('./protocol');
const { channels } = require('./containers/index');

log.initialize({ preload: true });

// See https://www.electronforge.io/config/makers/squirrel.windows#handling-startup-events
// for more details.
if (require('electron-squirrel-startup')) {
  app.quit();
}

/**
 * update-electron-app uses autoUpdater; on macOS that requires a Developer ID–signed
 * app bundle. Unsigned / ad-hoc builds throw "Could not get code signature" at startup.
 */
function shouldEnableAutoUpdater() {
  if (process.env.AWSAML_SKIP_AUTO_UPDATE === '1') {
    return false;
  }
  if (process.platform !== 'darwin') {
    return true;
  }
  try {
    const exe = app.getPath('exe');
    const appBundle = path.resolve(path.dirname(exe), '..', '..');
    const out = execSync(`codesign -dv "${appBundle}" 2>&1`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024,
    });
    if (/\bSignature=adhoc\b/i.test(out)) {
      return false;
    }
    return /\bAuthority=Developer ID Application:/.test(out);
  } catch {
    return false;
  }
}

// Bootstrap the updater
const enableAutoUpdater = app.isPackaged && shouldEnableAutoUpdater();
if (enableAutoUpdater) {
  try {
    const { updateElectronApp } = require('update-electron-app');
    updateElectronApp({ logger: log });
  } catch (err) {
    log.warn('Auto-updater failed to initialize', err);
  }
} else if (app.isPackaged && process.platform === 'darwin') {
  const reason = process.env.AWSAML_SKIP_AUTO_UPDATE === '1'
    ? 'AWSAML_SKIP_AUTO_UPDATE=1 is set.'
    : 'this build is not Developer ID signed (unsigned GitHub zip / ad-hoc builds cannot use autoUpdater).';
  log.info(`Auto-updater disabled: ${reason}`);
}

const isPlainObject = (value) => Object.prototype.toString.call(value) === '[object Object]';
const storagePath = path.join(app.getPath('userData'), 'data.json');
const isDev = process.env.NODE_ENV === 'development';
const WindowWidth = 800;
const WindowHeight = 800;

let mainWindow = null;
let baseUrl = process.env.ELECTRON_START_URL || Server.get('baseUrl');

global.Storage = require('./api/storage')(storagePath);
global.Manager = require('./api/reloader/manager')();

let storedMetadataUrls = Storage.get('metadataUrls') || [];

// Migrate from old metadata url storage schema to new one
if (isPlainObject(storedMetadataUrls)) {
  storedMetadataUrls = Object.keys(storedMetadataUrls).map((k) => ({
    name: storedMetadataUrls[k],
    url: k,
  }));

  Storage.set('metadataUrls', storedMetadataUrls);
}

// Disable cache
app.commandLine.appendSwitch('disable-http-cache');
// No reason for Awsaml to force Macs to use dedicated gfx
app.disableHardwareAcceleration();

app.on('window-all-closed', () => {
  app.quit();
});

let lastWindowState = Storage.get('lastWindowState');

if (lastWindowState === null) {
  lastWindowState = {
    height: WindowHeight,
    width: WindowWidth,
  };
}

protocol.registerSchemas();

app.on('ready', async () => {
  // eslint-disable-next-line global-require
  require('./menu');

  protocol.registerHandlers();

  const host = Server.get('host');
  const port = Server.get('port');

  Server.listen(port, host, () => {
    log.info(`Server listening on ${host}:${port}`);
  });

  Storage.set('session', {});

  mainWindow = new BrowserWindow({
    height: lastWindowState.height,
    show: false,
    title: 'Rapid7 - Awsaml',
    icon: 'images/icon.png',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
    width: lastWindowState.width,
    x: lastWindowState.x,
    y: lastWindowState.y,
  });

  mainWindow.on('close', () => {
    log.info('[Event] BrowserWindow close');
    const bounds = mainWindow.getBounds();

    Storage.set('lastWindowState', {
      height: bounds.height,
      version: 1,
      width: bounds.width,
      x: bounds.x,
      y: bounds.y,
    });

    Storage.delete('session');
    Storage.delete('authenticated');
    Storage.delete('multipleRoles');
  });

  mainWindow.on('closed', () => {
    log.info('[Event] BrowserWindow closed');
    mainWindow = null;
  });

  if (isDev) {
    mainWindow.openDevTools({ mode: 'detach' });
  } else {
    baseUrl = new URL(`awsaml:///${path.join(__dirname, '/../../build/index.html')}`).toString();
    log.info(`baseUrl: ${baseUrl}`);
    Server.set('baseUrl', baseUrl);
  }

  mainWindow.on('ready-to-show', () => {
    log.info('[Event] BrowserWindow ready-to-show');
    mainWindow.show();
  });

  log.info('BrowserWindow.loadURL');
  await mainWindow.loadURL(baseUrl);
  log.info('BrowserWindow.loadURL completed');

  mainWindow.webContents.on('did-finish-load', () => {
    log.info('[Event] BrowserWindow did-finish-load');
    loadTouchBar(mainWindow, storedMetadataUrls);
  });

  // set up IPC handlers
  Object.entries(channels).forEach(([namespace, value = {}]) => {
    log.info(`Loading handlers for ${namespace}`);
    Object.entries(value).forEach(([channelName, handler]) => {
      ipcMain.handle(channelName, handler);
    });
  });

  // set up dark mode handler
  ipcMain.handle('dark-mode:get', () => nativeTheme.shouldUseDarkColors);
  nativeTheme.on('updated', () => {
    mainWindow.webContents.send('dark-mode:updated', nativeTheme.shouldUseDarkColors);
  });

  // set up clipboard handler
  ipcMain.handle('copy', async (event, value) => {
    clipboard.writeText(value);
  });
});
