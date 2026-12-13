/**
 * @file src/main/index.ts
 * @description Electron 主进程入口模块。
 * 负责应用程序生命周期管理、单实例锁校验、本地 BRouter 初始化、
 * 后台 IPC 处理器注册以及主窗口（BrowserWindow）的创建与外链拦截。
 */
import path from 'path'
import os from 'os'
import { app, BrowserWindow, shell } from 'electron'
import { GeoPackageStore } from './db/geopackage'
import { closeCompanionWindows, registerIpcHandlers } from './ipc-handlers'
import { BRouterService } from './routing/brouter-service'
import { NationalRoadTiles } from './routing/national-roads'

let mainWindow: BrowserWindow | null = null
const store = new GeoPackageStore()
let routing: BRouterService | undefined
let quitCleanupStarted = false
let quitCleanupFinished = false
const fixtureFlag = app.commandLine.hasSwitch('roadplan-hidden-fixture') || process.argv.includes('--roadplan-hidden-fixture')
const fixtureRequested = fixtureFlag || process.env.ROADPLAN_HIDDEN_FIXTURE === '1'
const fixtureProfile = path.resolve(app.commandLine.getSwitchValue('user-data-dir') ||
  process.argv.find((arg) => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length) || '.')
const hiddenFixture = fixtureFlag && process.env.ROADPLAN_HIDDEN_FIXTURE === '1' && !app.isPackaged && process.env.ROADPLAN_ALLOW_MULTI_INSTANCE === '1' &&
  path.dirname(fixtureProfile) === path.resolve(os.tmpdir()) && /^roadplan-e2e-ud-[\w-]+$/.test(path.basename(fixtureProfile))

/**
 * 创建并配置主应用窗口；开启 contextIsolation 并禁用 nodeIntegration 以保证渲染进程隔离安全。
 */
function createWindow(): void {
  mainWindow = new BrowserWindow({
    ...(hiddenFixture ? { show: false, focusable: false, skipTaskbar: true } : {}),
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'Meridian · 子午线',
    icon: path.join(app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'build'), 'icon.ico'),
    backgroundColor: '#1e1f22',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      ...(hiddenFixture ? { backgroundThrottling: false } : {}),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}

if (fixtureRequested && !hiddenFixture) {
  console.error('Fixture tests require an unpackaged application and an isolated temporary profile.')
  app.exit(2)
} else if (process.env.ROADPLAN_ALLOW_MULTI_INSTANCE !== '1' && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow && !hiddenFixture) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    const runtimeDir = app.isPackaged ? path.join(process.resourcesPath, 'routing-core') : path.resolve(__dirname, '../../dist/brouter-core')
    const loopbackFixture = hiddenFixture && /^http:\/\/127\.0\.0\.1:\d{1,5}\/brouter$/.test(process.env.ROADPLAN_BROUTER_URL ?? '')
    routing = new BRouterService(app.getPath('userData'), path.join(runtimeDir, 'profiles2'),
      loopbackFixture ? undefined : new NationalRoadTiles(), undefined, loopbackFixture ? undefined : runtimeDir)
    if (hiddenFixture) app.on('browser-window-created', (_event, window) => {
      const unexpectedVisibility = () => { console.error('Fixture window became visible or focused'); app.exit(3) }
      window.on('show', unexpectedVisibility)
      window.on('focus', unexpectedVisibility)
    })
    registerIpcHandlers(store, routing, hiddenFixture)
    createWindow()
    if (!loopbackFixture) void routing.startLocalServer().catch(() => undefined)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
      }
    })
  })
}

app.on('before-quit', (event) => {
  if (quitCleanupFinished || !routing) return
  event.preventDefault()
  if (quitCleanupStarted) return
  quitCleanupStarted = true
  closeCompanionWindows()
  void routing.close().catch(() => undefined).finally(() => {
    quitCleanupFinished = true
    app.quit()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
