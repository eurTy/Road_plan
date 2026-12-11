# RoadPlan Studio · 迹路工作台

Windows 桌面端 **二合一骑行路线规划与个人历史足迹重建工作台**，基于 Electron 35 + React 19 + TypeScript + Tailwind CSS v4 + MapLibre GL 构建。

Windows x64 提供安装包和单文件便携版。 [下载 RoadPlan Studio 1.0.3](https://github.com/eurTy/Road_plan/releases/tag/v1.0.3)

---

## 核心功能

### 1. 路书规划模式（Planner）
- **高响应交互式标点与改道**
  - 空路书双击地图设起点，开始后单击空白处加点。
  - 按住已有骑行路线拖动。拖动时显示连接预览，停留约 100 ms 后请求道路预览，松手重算该段。`Esc` 取消。
  - 右键可显式插入途经点或添加路点提示。指南针复位为北向上（`N`），俯视按钮重置倾斜角（`U`）。
  - **途经点管理与合并**：支持点位互换排序、插入中间控制点、合并两段及以上连续路线、返程反转及 `Ctrl+Z` / `Ctrl+Y` 多步撤销重做。
- **多策略骑行算路**
  - **本地 BRouter 算路**。Windows 版带精简 Java 运行环境和默认核心区算路瓦片，使用已缓存路网时可离线规划。
  - **最近距离**。以可骑道路的实际长度为代价，生成三档共享的距离基准。
  - **大路优先**。对可骑普通干线、一级道路和二级道路应用距离折算。候选的实际绕行上限为基准的 8% 与 8 公里中的较小值。
  - **最小爬坡**。使用同源高程比较少爬与多骑的收益。候选的实际绕行上限为基准的 5% 与 5 公里中的较小值。缺少可比高程时使用最短基准。
  - **轮渡 / 手绘折线**：两岸实际道路接通时，骑行路线可自动选中轮渡并显示携车条件。`水上（手绘）` 和无路网区域的手绘折线可用来记录草稿。
  - **路线备选**：在地图点击浅色路线或编号，比较完整分段里程。`隐藏备选` 可只显示当前路线，侧栏支持独立重算一段。
  - **高德复核**。配置高德 Web 服务 Key 后，可核对中国大陆通行存疑的桥隧。隐私区内的复核点会跳过查询。 [高德普通自行车接口](https://lbs.amap.com/api/webservice/guide/api/newroute)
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

### 4. 按需下载离线路网

- Windows 版默认带 `E115_N20.rd5` 和 `E115_N25.rd5` 两块瓦片，覆盖福建常用路线。首次规划超出已缓存覆盖的路段时，应用从 BRouter 公共目录下载所需的 5° × 5° `.rd5`，校验后继续用原点位算路。请求地址只含瓦片名。 [BRouter 公共路网目录](https://brouter.de/brouter/segments4/) · [OpenStreetMap 数据许可](https://www.openstreetmap.org/copyright)
- 算路侧栏显示下载进度，支持取消和重试。瓦片校验通过后保存在用户数据目录，重启后可继续离线使用。「离线算路」面板显示内置和缓存的瓦片。
- OpenFreeMap 提供底图显示瓦片。BRouter 的 `.rd5` 储存用于搜索的道路拓扑、方向、骑行属性和高程数据。
- 缺图下载失败、超时，或规划时选择「改用在线应急」，会将本段途经点提交给 FOSSGIS Valhalla。Valhalla 超时或服务繁忙时切换到 FOSSGIS OSRM 骑行图。路线标出实际服务，恢复下载后可用「重算为本地离线」切回。启用的隐私区内有途经点、隐私配置无法读取或设置了避让点时，途经点留在本机。应急路线使用公共自行车规则，跨水桥隧和国内禁非路段需人工复核。 [FOSSGIS 使用政策](https://routing.openstreetmap.de/about.html#usage-policy)
- 桥隧明确禁骑时先尝试绕行，未找到可骑绕行的路段会阻止 FIT 和 GPX 导出。地图和侧栏会高亮通行待核实的敏感桥隧，可先导出 GeoJSON 草稿。对这些桥隧和公共应急路线，每次导出 FIT 或 GPX 前都需确认当次的核验提示。

### 算路架构

桌面端用随包 Java 启动 BRouter，仅通过本机回环地址提交途经点。现有 `.brf` 策略负责骑行代价，BRouter 读取 `.rd5` 搜索道路。拖线预览使用已有瓦片，正式算路可触发下载。 [BRouter](https://github.com/abrensch/brouter)

「更偏平缓」「均衡标准」「接受爬坡」适用于顺畅主路和辅路优先。顺畅主路仍用纯距离最短路线约束候选绕行，在可比较的同源高程上评估爬坡代价。不同档位可能选中同一条满足条件的路线。

---

## 目录结构

```text
Road_plan/
├── src/
│   ├── main/               # Electron 主进程（GeoPackage、轨迹解析/导出、算路和 IPC）
│   ├── preload/            # ContextBridge 安全接口暴露
│   ├── renderer/           # React 19 + Zustand + MapLibre GL + Chart.js 前端界面
│   ├── shared/             # 共享类型、坐标纠偏、测地线几何、OpenFreeMap 样式与分级配色
│   └── tests/              # Vitest 单元测试与高强度压力测试
├── e2e/                    # Playwright Electron 真实界面端到端测试
└── docs/                   # 架构设计方案、产品方向分析与功能测试规划
```

上一版的 Go 算路源码可在 `v1.0.2` 中查看。 [Go 算路源码](https://github.com/eurTy/Road_plan/tree/v1.0.2/engine)

---

## 快速开始

### 环境要求
- **Node.js** 20+（自带 `npm`）
- **Windows x64 JDK 17**（构建时通过 `jlink` 生成随包运行环境）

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

# 运行 Playwright Electron 本地算路端到端测试（需先 npm run build）
npm run test:e2e

# 打包 Windows 单文件便携版（dist/RoadPlan Studio-1.0.3-Portable.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win:portable

# 打包 Windows 免安装目录版（dist/win-unpacked/RoadPlan Studio.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win:dir

# 打包 Windows NSIS 安装程序（dist/RoadPlan Studio-Setup-1.0.3.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win
```

目录版的 EXE 和相邻资源共同运行。打开完整 `win-unpacked` 目录里的 `RoadPlan Studio.exe`。

### 真实路网复测

默认复测使用内置瓦片，在独立的临时配置中启动应用，清除构建机的 Java 环境变量并在断网条件下算路。传入 Windows 目录版程序可测打包后的运行环境，`--download` 增测台州瓦片首次下载和重启后的离线复用。

```powershell
npm run test:e2e -- --exe "dist/win-unpacked/RoadPlan Studio.exe" --download
```

### 在线应急与进程清理复测

```powershell
node e2e/brouter-online-emergency.e2e.mjs "dist/win-unpacked/RoadPlan Studio.exe"
node e2e/brouter-process-lifecycle.e2e.mjs "dist/win-unpacked/RoadPlan Studio.exe"
```

应急测试默认模拟公网响应。手动加 `--live` 时只发两次实际线路请求，各验证一次 Valhalla 和 OSRM 骑行端点。 [FOSSGIS 使用政策](https://routing.openstreetmap.de/about.html#usage-policy) · [Valhalla 公共节点说明](https://github.com/valhalla/valhalla#demo-server)

---

## 相关文档

- [实现方案文档](docs/design/个人自用骑行路线规划-实现方案.md)
- [产品方向分析](docs/product/RoadPlan-Studio-产品方向分析.md)
- [高强度功能测试规划](docs/test-plan/RoadPlan-Studio-功能测试规划.md)
- [桥隧、轮渡与随机路网实测优化日志](docs/test-plan/results/路线规划优化日志.md)
