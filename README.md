# RoadPlan Studio · 迹路工作台

Windows 桌面端 **二合一骑行路线规划与个人历史足迹重建工作台**，基于 Electron 35 + React 19 + TypeScript + Tailwind CSS v4 + MapLibre GL 构建。

---

## 核心功能

### 1. 路书规划模式（Planner）
- **高响应交互式标点与改道**
  - 空路书双击地图设起点，开始后单击空白处加点。
  - 按住已有骑行路线拖动。拖动时显示连接预览，停留约 100 ms 后请求道路预览，松手重算该段。`Esc` 取消。
  - 右键可显式插入途经点或添加路点提示。指南针复位为北向上（`N`），俯视按钮重置倾斜角（`U`）。
  - **途经点管理与合并**：支持点位互换排序、插入中间控制点、合并两段及以上连续路线、返程反转及 `Ctrl+Z` / `Ctrl+Y` 多步撤销重做。
- **多策略骑行算路**
  - **本地 Go 算路**。导入对应地区的 OpenStreetMap 路网后即可离线规划。途经点、路网和路线在本机处理。
  - **最近距离**。以可骑道路的实际长度为代价，生成三档共享的距离基准。
  - **大路优先**。对可骑普通干线、一级道路和二级道路应用距离折算。候选的实际绕行上限为基准的 8% 与 8 公里中的较小值。
  - **最小爬坡**。使用同源高程比较少爬与多骑的收益。候选的实际绕行上限为基准的 5% 与 5 公里中的较小值。缺少可比高程时使用最短基准。
  - **轮渡 / 手绘折线**：两岸实际道路接通时，骑行路线可自动选中轮渡并显示携车条件。`水上（手绘）` 和无路网区域的手绘折线可用来记录草稿。
  - **路线备选**：在地图点击浅色路线或编号，比较完整分段里程。`隐藏备选` 可只显示当前路线，侧栏支持独立重算一段。
  - **高德复核**。配置高德 Web 服务 Key 后，可核对中国大陆通行存疑的桥隧。高德支持绕行时，由本地 Go 路网复算并验证接道。隐私区内的复核点会跳过查询。 [高德普通自行车接口](https://lbs.amap.com/api/webservice/guide/api/newroute)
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

### 4. 导入本地路网

- 本地数据覆盖不足时，可在「离线算路」下载本次路线所需的公开区域数据。应用在本机按整段路线选择区域，只向 Geofabrik 请求公开目录和区域文件，下载后用 Go 合并相邻地区并重算原点位。 [全球 OSM 地区数据](https://download.geofabrik.de/) · [OpenStreetMap 数据许可](https://www.openstreetmap.org/copyright)
- 也可手动选择一个或多个地区的 `.osm.pbf` 或 `.osm`。覆盖不足、250 米内没有可骑接点、接点间不连通会分别提示。跨区规划可一起导入相邻地区，按共享的 OSM 节点连接。
- 可将 `.hgt` 或 `.hgt.gz` 高程放在路网文件所在目录，或同级的 `elevation` 子目录。导入时采样高程，供坡度和爬坡比较使用。 [公开地形数据](https://registry.opendata.aws/terrain-tiles/)
- 手动导入会重建手动路网，并与内置及已下载的路网一同参与算路。已下载的区域数据会缓存，可用于以后合并新的跨区路线。在线底图的加载需要网络。

### 算路架构

Go 将 OSM 道路构建成有向路网，用空间索引吸附途经点，以 A* 搜索路径。搜索沿实际道路边推进，保留经过转向限制所需的状态。单行、通行权限和避让先于策略代价。路面、道路等级和高程在相应的骑行策略中参与比较。实现参考了 Valhalla 的道路吸附和 A* 设计，以及 GraphHopper 的道路属性和骑行代价模型。 [Valhalla 算法](https://github.com/valhalla/valhalla/blob/master/docs/docs/contributing/architecture/thor/path-algorithm.md) · [GraphHopper 代价模型](https://github.com/graphhopper/graphhopper/blob/master/docs/core/custom-models.md)

桌面端通过标准输入输出调用同一个 Go 进程完成规划、拖线预览及足迹草线吸附。正式算路优先于预览，取消请求会结束相应搜索。桌面路网按地区导入，内存用量随导入范围增长。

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
├── engine/                 # Go OSM 路网导入、A* 搜索、请求调度和几何匹配
├── e2e/                    # Playwright Electron 真实界面端到端测试
└── docs/                   # 架构设计方案、产品方向分析与功能测试规划
```

---

## 快速开始

### 环境要求
- **Node.js** 20+（自带 `npm`）
- **Go** 1.24+（编译新版时需要，桌面运行使用随包提供的可执行文件）

### 安装依赖与启动开发模式
```powershell
npm ci
npm run build:engine
npm run dev
```

### 类型检查、测试与打包
```powershell
# TypeScript 类型检查（Node + Web）
npm run typecheck

# 运行 Vitest 单元测试与路线审计
npm test
npx vitest run --config e2e/route-audit.config.ts

# Go 算路核心测试
Push-Location engine
go test ./...
Pop-Location

# 构建 Go 核心和桌面应用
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

目录版的 EXE 和相邻资源共同运行。打开完整 `win-unpacked` 目录里的 `RoadPlan Studio.exe`。

### 真实路网复测

构建后可从地区文件生成需随应用分发的路网，或用同一个路网运行桌面复测。放在 `dist/engine/road-network.rpg` 的路网将随 Windows 包提供。以下复测参数使用已合并福建、广岛和开普敦的验收路网。

```powershell
dist/engine/roadplan-router.exe --import-osm dist/engine/road-network.rpg fujian.osm.pbf hiroshima.osm.pbf capetown.osm.pbf
npm run test:e2e -- dist/engine/road-network.rpg
```

桌面测试还在隔离路网中验证导入、预览、覆盖外提示，以及模拟高德绕行结果时的本地复算。发布包可在「离线算路」查看数据来源。 [OpenStreetMap 贡献者](https://www.openstreetmap.org/copyright)

---

## 相关文档

- [实现方案文档](docs/design/个人自用骑行路线规划-实现方案.md)
- [产品方向分析](docs/product/RoadPlan-Studio-产品方向分析.md)
- [高强度功能测试规划](docs/test-plan/RoadPlan-Studio-功能测试规划.md)
- [桥隧、轮渡与随机路网实测优化日志](docs/test-plan/results/路线规划优化日志.md)
