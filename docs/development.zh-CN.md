# Meridian 开发与构建

[返回首页](../README.md) · [使用手册](guide.zh-CN.md) · [备用 BRouter 服务](../deploy/brouter/README.md)

## 目录结构

```text
Meridian/
├── src/
│   ├── main/               # Electron 主进程（GeoPackage、轨迹解析/导出、算路和 IPC）
│   ├── preload/            # ContextBridge 安全接口暴露
│   ├── renderer/           # React 19 + Zustand + MapLibre GL + Chart.js 前端界面
│   ├── shared/             # 共享类型、坐标纠偏、测地线几何、OpenFreeMap 样式与分级配色
│   └── tests/              # Vitest 单元测试与高强度压力测试
├── archive/go-routing-20261211/   # Go 引擎、四叉树设计和验证记录
├── e2e/                    # Playwright Electron 真实界面端到端测试
└── docs/                   # 架构设计方案、产品方向分析与功能测试规划
```

---

## 快速开始

### 环境要求
- **Node.js** 20+（自带 `npm`）
- **Windows x64 JDK 17**（构建时通过 `jlink` 生成随包运行环境）

首次构建需要联网下载 BRouter、校验过的原生补丁输入和两块路网。构建缓存保存在 `dist/.brouter-assets`。在仓库根目录执行下列命令。

### 安装依赖与启动开发模式
```powershell
npm ci
npm run build:brouter
npm run dev
```

### 类型检查、测试与打包
```powershell
# TypeScript 类型检查（Node + Web）
npm run typecheck

# 运行 Vitest 单元测试与路线审计
npm test
npx vitest run --config e2e/route-audit.config.ts

# 准备 BRouter 资源并构建桌面应用
npm run build

# 构建后运行本地算路、桌面交互和五点连续标点测试
npm run test:e2e -- --corridor
node e2e/app.e2e.mjs
node e2e/app.e2e.mjs --port-transfer
node e2e/app.e2e.mjs --elevation-click
node e2e/app.e2e.mjs --long-drag
node e2e/app.e2e.mjs --progressive-stress
node e2e/brouter-preferences.e2e.mjs
node e2e/brouter-profile-weights.e2e.mjs

# 打包 Windows 单文件便携版（dist/Meridian-1.2.0-Portable.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win:portable -- --publish never

# 打包 Windows 免安装目录版（dist/win-unpacked/Meridian.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win:dir -- --publish never

# 打包 Windows NSIS 安装程序（dist/Meridian-Setup-1.2.0.exe）和便携版
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win -- --publish never
```

目录版的 EXE 和相邻资源共同运行。打开完整 `win-unpacked` 目录里的 `Meridian.exe`。

### 验证 Windows 发布文件

在已提交的源码上构建，确保 `MERIDIAN_PRIVATE_BUILD` 未启用。校验需要本机安装 7-Zip。默认使用 `%ProgramFiles%\7-Zip\7z.exe`，也可以用环境变量 `SEVEN_ZIP` 指定路径。

```powershell
node scripts/verify-windows-release.mjs
```

脚本核对应用名、版本、发布仓库、内置 Key 为空、Java 运行时、BRF 和 RD5，解开两个程序包并逐文件对比目录版。通过后会从当前 Git 提交导出源码，生成校验清单和验证报告，共 10 个文件，放在 `dist/release-<版本号>` 下。前两个参数可分别指定构建目录和新的交付目录。已有交付目录不会被覆盖。

### 真实路网复测

默认复测使用内置瓦片，在独立的临时配置中启动应用，清除构建机的 Java 环境变量并在断网条件下算路。传入 Windows 目录版程序可测打包后的运行环境，`--download` 增测台州瓦片首次下载和重启后的离线复用。

```powershell
npm run test:e2e -- --exe "dist/win-unpacked/Meridian.exe" --download
```

### 智能优先、在线回退与进程清理复测

```powershell
node e2e/brouter-delta-integrations.e2e.mjs "dist/win-unpacked/Meridian.exe"
node e2e/brouter-process-lifecycle.e2e.mjs "dist/win-unpacked/Meridian.exe"
```

集成复测模拟在线 BRouter、高德和瓦片服务，通过随包 BRouter 实际运行本地算路。

## 兼容性约定

- 保留 Windows 安装标识 `com.roadplan.studio` 和用户目录 `%APPDATA%\roadplan-studio`。常规启动沿用已有项目、IndexedDB 草稿、个人设置和路网。测试使用显式的 `--user-data-dir` 隔离配置。
- 内部 IPC、历史路书字段、`roadplan_*` 算路参数和既有环境变量保持兼容。地图上的通行限制继续由 BRouter 与应用共同检查。
- 发布前关闭私有 Key 注入。源码包从提交导出，不打包工作目录。请勿提交个人路书、测试配置、私有 Key 或原始轨迹。

## 设计与回归资料

历史分析记录反映当时的版本，当前行为以使用手册和自动化测试为准。

- [实现方案文档](design/个人自用骑行路线规划-实现方案.md)
- [产品方向分析](product/Meridian-产品方向分析.md)
- [高强度功能测试规划](test-plan/Meridian-功能测试规划.md)
- [桥隧、轮渡与随机路网实测优化日志](test-plan/results/路线规划优化日志.md)
