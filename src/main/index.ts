/**
 * @file src/main/index.ts
 * @description Electron 主进程入口模块。
 * 负责应用程序生命周期管理、单实例锁校验、内置/用户目录 BRouter 离线服务初始化、
 * 后台 IPC 处理器注册以及主窗口（BrowserWindow）的创建与外链拦截。
 */
import path from 'path'
import { app, BrowserWindow, shell } from 'electron'
import { GeoPackageStore } from './db/geopackage'
import { closeCompanionWindows, registerIpcHandlers } from './ipc-handlers'
import { BRouterService } from './routing/brouter-service'

let mainWindow: BrowserWindow | null = null
const store = new GeoPackageStore()
let brouter: BRouterService

/**
 * 创建并配置主应用窗口；开启 contextIsolation 并禁用 nodeIntegration 以保证渲染进程隔离安全。
 */
function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'RoadPlan Studio · 迹路工作台',
    backgroundColor: '#0f172a',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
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

const gotLock = process.env.ROADPLAN_ALLOW_MULTI_INSTANCE === '1' ? true : app.requestSingleInstanceLock()

if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    const profilesDir = app.isPackaged
      ? path.join(process.resourcesPath, 'resources', 'profiles')
      : path.join(app.getAppPath(), 'resources', 'profiles')

    brouter = new BRouterService(app.getPath('userData'), profilesDir)
    brouter.warmUpOnlineProfiles()
    registerIpcHandlers(store, brouter)
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
      }
    })
  })
}

app.on('before-quit', () => {
  closeCompanionWindows()
  if (brouter) {
    brouter.stopLocalServer()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
