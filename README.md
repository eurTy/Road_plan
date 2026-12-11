# RoadPlan Studio · 迹路工作台

Windows 桌面端 **二合一骑行路线规划与个人历史足迹重建工作台**，基于 Electron 35 + React 19 + TypeScript + Tailwind CSS v4 + MapLibre GL 构建。

---

## 核心功能

### 1. 路书规划模式（Planner）
- **高响应交互式标点与改道**
  - 左键点击地图连续标点、拖拽节点实时路线预览（220 ms 防抖、`> 60 km` 大跨度自动切换轻量橡皮筋预览、并发算路可中止与限流）。
  - **右键点击已有路线**：弹出上下文菜单，支持 **在此增加途经点**（沿路网原位切分、零远程请求）、**移动/改道该路段**（鼠标拖动实时预览，左键确认落点，`Esc` 或右键取消）与 **添加路点提示**。
  - **途经点管理与合并**：支持点位互换排序、插入中间控制点、合并两段及以上连续路线、返程反转及 `Ctrl+Z` / `Ctrl+Y` 多步撤销重做。
- **多策略骑行算路**
  - **骑行 · 辅路优先**（`resources/profiles/cycling-frontage-first.brf`）：优先专用自行车道与二/三级辅路，允许短距离合理通行并抑制无意义绕村。
  - **骑行 · 顺畅主路**（`resources/profiles/cycling-main-road.brf`）：按实际距离算路，优先连续可骑的国道路段。国内疑似桥隧和明显国道绕行可调用高德普通自行车做局部复核。
  - **轮渡 / 手绘折线**：两岸实际道路接通时，骑行路线可自动选中轮渡并显示携车条件。`水上（手绘）` 和无路网区域的手绘折线可用来记录草稿。
  - **路线备选**：在地图点击浅色路线或编号，比较完整分段里程。`隐藏备选` 可只显示当前路线，侧栏支持独立重算一段。
- **码表路点提示 & 海拔坡度剖面图**
  - 支持 `住宿`、`补水`、`补给`、`垭口`、`提示` 5 类彩色分类徽标；支持右键点位/路线新增或二次编辑，留空备注时仅显示纯分类标签，点击列表项可自动飞往对应位置。
  - 底部海拔与坡度剖面图（Chart.js）支持鼠标悬停实时联动地图标记点位置。
- **标准文件导出**：一键导出 `.fit`、`*.gpx`、`*.geojson` 路书文件至码表或导航设备。

### 2. 历史足迹台账模式（Footprint）
- **多格式轨迹导入**：支持 `.fit`、`.gpx`、`.tcx` 及 `.zip` 批量解析与停表/飘移断点异常检测。
- **OGC GeoPackage（`.gpkg`）7 表审计台账**：内置 `sql.js` + `wkx` 引擎持久化管理 `records`、`footprint_segments`、`visits`、`journeys`、`decisions`、`releases`、`sources` 七张表，严格区分原始记录、正式线段与独立通过次数（`62.5%` / `75%` / `87.5%` 透明度分级）。
- **核验队列与撤回锁定**：支持待核草线（`draft`）采纳/挂起（`hold`）/撤回（`withdrawn` 几何哈希防复活锁定）与快照回滚。
- **隐私区裁切与脱敏交付**：支持圆形与多边形隐私禁区整段几何裁切，输出白名单字段的 `footprints.geojson`、清除全部私有台账与隐私区的 `footprints-sanitized.gpkg` 及 `audit-report.md` 审计报告。

### 3. 多底图切换、内置等高线与中英名称规则
- **6 种底图模式**：
  - **OSM 矢量详图 (WGS-84)**：OpenFreeMap Liberty 全量矢量图。
  - **CyclOSM 骑行中英专图 (WGS-84)**：OpenFreeMap Bright 矢量 + 骑行道高亮 + **内置 `maplibre-contour` DEM 地形等高线与山地起伏晕渲**（水系/道路自动压盖在等高线上方）。
  - **骑行路线热力图 · Strava 风格 (WGS-84)**：Positron 浅色底图 + 个人骑行热力叠加（支持自定义热力瓦片 URL）。
  - **卫星混合图 (WGS-84)**：Esri World Imagery 高清影像 + 省界/国界与路网中文标注叠加。
  - **高德路网底图 (GCJ-02)**：渲染层动态坐标系纠偏对齐。
  - **自定义 XYZ 瓦片源**：支持用户填写任意 `{z}/{x}/{y}` 瓦片地址。
- **名称语言策略**：境内统一中文优先，境外统一显示中文或英文（不回退当地非拉丁小语种）。

### 4. 本地离线算路（BRouter）
- 内置离线引擎管理器，支持在界面中一键下载 `brouter.jar` 与 5°×5° `.rd5` 离线网格并启动 `127.0.0.1:17777` 本地算路服务（需本机安装 Java）；未启动本地服务时自动回退在线 `brouter.de`。

---

## 目录结构

```text
Road_plan/
├── src/
│   ├── main/               # Electron 主进程（GeoPackage 存储、轨迹解析/导出、BRouter/地名检索、IPC）
│   ├── preload/            # ContextBridge 安全接口暴露
│   ├── renderer/           # React 19 + Zustand + MapLibre GL + Chart.js 前端界面
│   ├── shared/             # 共享类型、坐标纠偏、测地线几何、OpenFreeMap 样式与分级配色
│   └── tests/              # Vitest 单元测试与高强度压力测试
├── resources/profiles/     # BRouter 自定义骑行规则（.brf）
├── e2e/                    # Playwright Electron 真实界面端到端测试
└── docs/                   # 架构设计方案、产品方向分析与功能测试规划
```

---

## 快速开始

### 环境要求
- **Node.js** 20+（自带 `npm`）
- **Java** 11+（可选，仅启用本地离线 BRouter 引擎时需要）

### 安装依赖与启动开发模式
```powershell
npm ci
npm run dev
```

### 类型检查、测试与打包
```powershell
# TypeScript 类型检查（Node + Web）
npm run typecheck

# 运行 Vitest 单元测试与路线审计
npm test
npx vitest run --config e2e/route-audit.config.ts

# 构建主进程、Preload 与渲染进程产物
npm run build

# 运行 Playwright Electron 真实界面端到端测试（需先 npm run build）
npm run test:e2e

# 打包 Windows 单文件便携版 / Portable 版（免安装直接双击运行：dist/RoadPlan Studio-1.0.0-Portable.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win:portable

# 打包 Windows 免安装目录版（dist/win-unpacked/RoadPlan Studio.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win:dir

# 打包 Windows NSIS 安装程序（dist/RoadPlan Studio-Setup-1.0.0.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win
```

目录版的 EXE 和相邻资源共同运行。桌面快捷方式的目标应指向完整 `win-unpacked` 目录里的 `RoadPlan Studio.exe`。使用本地 BRouter 可在目标后添加 `--local-routing`。

### 真实路网复测

先在软件的离线算路界面下载 BRouter 和测试区域网格。高德对照使用已在本机配置的 Web 服务 Key，也可由当前终端提供 `AMAP_WEB_SERVICE_KEY`。运行器复制必要文件到测试实例，并按清单点击真实地图点位。

```powershell
node e2e/real-route-review.mjs "dist/win-unpacked/RoadPlan Studio.exe" "$env:APPDATA/roadplan-studio" "out/live-check" shantou --random-domestic "docs/test-plan/fixtures/2026-12-11-shantou-shanghai.json"
node e2e/real-route-review.mjs "dist/win-unpacked/RoadPlan Studio.exe" "$env:APPDATA/roadplan-studio" "out/ferry-check" ferries --ferry-crossings "docs/test-plan/fixtures/crossing-facilities.geojson"
```

复测已有路书时，可在最后一个参数提供本机 JSON 文件，使用 `shantou` 或 `quanzhou` 字段传入按顺序排列的 WGS 84 `[经度, 纬度]` 点。公开测试点及桥隧渡线来自 [OpenStreetMap 贡献者](https://www.openstreetmap.org/copyright)，适用开放数据库许可证。

---

## 相关文档

- [实现方案文档](docs/design/个人自用骑行路线规划-实现方案.md)
- [产品方向分析](docs/product/RoadPlan-Studio-产品方向分析.md)
- [高强度功能测试规划](docs/test-plan/RoadPlan-Studio-功能测试规划.md)
- [桥隧、轮渡与随机路网实测优化日志](docs/test-plan/results/路线规划优化日志.md)
