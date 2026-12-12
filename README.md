# Meridian · 子午线

Windows 桌面端 **二合一骑行路线规划与个人历史足迹重建工作台**，基于 Electron 35 + React 19 + TypeScript + Tailwind CSS v4 + MapLibre GL 构建。

Windows x64 提供便携版和安装版。[已发布版本](https://github.com/eurTy/Road_plan/releases/latest) · [v1.1.0 更新说明](release-notes.zh-CN.md)

## v1.1.0 快速上手

- **全屏地图与双主题玻璃界面**　默认使用日间白玻璃。点击右上角的月亮或太阳切换深色与日间模式，应用会记住选择。点击左上角品牌可收起侧栏。
- **边规划边复核**　两阶段渐进算路先显示通过通行检查的主线，再补齐复核与备选。拖动路线时可预览两侧的真实道路。
- **长途骑行**　超过 100 公里后逐步放宽绕行预算，每段仍限 250 公里。符合条件的高德备选可点击「按此走向试算 3D 路网」重建带高程的路线。

**升级与首次运行**　Meridian · 子午线沿用 RoadPlan Studio 的 Windows 应用标识、文件名和用户数据目录。使用原 Windows 账户即可继续打开原有 `.gpkg` 路书，并沿用已保存的高德 Key 与 `.rd5` 缓存。安装包未签名，首次运行如遇 SmartScreen 提示，请先确认下载来源并核对 `SHA256SUMS.txt`，再选择「更多信息 → 仍要运行」。

---

## 核心功能

### 1. 路书规划模式（Planner）
- **高响应交互式标点与改道**
  - 空路书双击地图设起点，开始后单击空白处加点。
  - **两阶段渐进算路**先完成本地通行检查，显示主线、里程、爬升和海拔剖面。显示「已出线，复核中」时可以继续标点，后台会补齐高德复核和备选方案。
  - **拖线改道**使用本地已有路网，拖动点两侧独立预览。蓝色实线表示已求出的道路，橙色表示通行待核，虚线表示尚未接通。明确禁骑的路段不会显示为可骑预览。单侧跨度超过 60 公里时，沿原路线取约 12 公里外的道路顶点做局部预览。松手后完整重算，按 `Esc` 取消。预览不参与正式缓存或导出。
  - 右键点击主线可插入途经点或添加路点提示。单击可用的备选线直接切换，单击原线切回，右键点击备选线可先预览。路线重叠时从列表中选择。指南针复位为北向上（`N`），`2D` 按钮重置倾斜角（`U`）。
  - **途经点管理与合并**：支持点位互换排序、插入中间控制点、合并两段及以上连续路线、返程反转及 `Ctrl+Z` / `Ctrl+Y` 多步撤销重做。
- **多策略骑行算路**
  - **本地 BRouter 算路**。Windows 版带精简 Java 运行环境和默认核心区算路瓦片，使用已缓存路网时可离线规划。
  - **最近距离**按可骑道路的实际长度求解，为三种策略提供距离基准。
  - **大路优先**更偏向平缓、连续的可骑干道。普通分隔式干道不会仅因单向通行被重罚。缺少骑行设施证据且车道数至少为 3 或限速达到 80 km/h 的高暴露干道仍会降权。道路编号和骑行网络标记不能解除禁骑限制。
  - **最小爬坡**按同源高程比较节省的爬升与额外里程。缺少可比高程时使用距离基准。
  - **长途绕行**以每段的基准里程计算。100 公里以内，大路优先和最小爬坡的绕行上限分别为 8% 和 5%。超过 100 公里后，基准每增加 10 公里，两项上限分别在 8 公里和 5 公里基础上增加 400 米和 300 米。高暴露桥隧的安全绕行也随距离放宽，单段总里程始终不得超过 250 公里。
  - **桥隧坡度**。本地原生引擎按桥隧两端高差和沿线长度计算结构坡度，将异常的出入口接道坡度标为未知。已知路段仍参与最小爬坡的首次搜索。[固定点位复测](docs/test-plan/results/v1.0.4-portal-grade.md)
  - **轮渡 / 手绘折线**：两岸实际道路接通时，骑行路线可自动选中轮渡并显示携车条件。`水上（手绘）` 和无路网区域的手绘折线可用来记录草稿。
  - **高德备选**可从地图路线、编号或侧栏统一选择。重叠路线可从列表中选择。卡片区分高德原报与接驳后里程，说明接道失败、同向车道不匹配、超时、额度不足或桥隧待核等原因。整段链接使用该段起终点，局部复核链接仅对应所查桥隧。仅供对比的待核线不能直接切换。
  - **按此走向试算 3D 路网**只在点击时执行。符合条件的高德方案可按原途经点和避让要求重新算路。通过检查后，可比较完整高程、里程、爬升和待核桥隧，选择「切换为主线」或「恢复原路线」。试算失败保留原主线。
  - **高德复核**。配置高德 Web 服务 Key 后，可核对中国大陆通行存疑的桥隧。隐私区内的复核点会跳过查询。 [高德普通自行车接口](https://lbs.amap.com/api/webservice/guide/api/newroute)
- **码表路点提示 & 海拔坡度剖面图**
  - 支持 `住宿`、`补水`、`补给`、`垭口`、`提示` 5 类路点。右键点位或路线即可添加或编辑，留空备注时仅显示分类，点击列表项可定位。
  - 底部海拔与坡度剖面图（Chart.js）支持鼠标悬停实时联动地图标记点位置。
- **标准文件导出**：一键导出 `.fit`、`*.gpx`、`*.geojson` 路书文件至码表或导航设备。

#### 调整工作台布局

- 侧栏的快捷操作依次为撤销、重做、返程、清空路线和手绘。分隔线区分各途经点，点位右侧显示到达该点的分段里程。展开下方摘要可查看备选、风险和算路记录。
- 在右侧图层菜单中显示或隐藏备选路线。可拖动图层按钮、搜索栏和备选编号。已有搜索文字时拖左侧放大镜。拖加减号可移动视角工具组，指南针仍可旋转地图。`2D` 按钮可独立移动。
- 拖标题移动路线询问框、分段菜单和路点编辑框。移动备选编号不会切换路线，平移或缩放地图后编号会重新排布。常驻控件的位置在当前窗口内保留，可在图层菜单选择「恢复地图控件位置」。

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

### 4. 算路与缓存

- Windows 版默认带 `E115_N20.rd5` 和 `E115_N25.rd5` 两块瓦片，覆盖福建常用路线。切换到本地算路时，若超出已有瓦片覆盖，应用从 BRouter 公共目录下载所需的 5° × 5° `.rd5`，校验后继续用原点位算路。下载请求地址只含瓦片名。 [BRouter 公共路网目录](https://brouter.de/brouter/segments4/) · [OpenStreetMap 数据许可](https://www.openstreetmap.org/copyright)
- 算路侧栏显示下载进度，支持取消和重试。「算路与缓存」面板显示内置瓦片和非内置缓存占用，可删除单块缓存或一键清理。缓存上限默认 1 GiB，可选 512 MiB 或 2 GiB。超过上限时按最近使用时间清理，目标为上限的 85% 以下。内置瓦片和正在算路的瓦片受到保护。
- OpenFreeMap 提供底图显示瓦片。BRouter 的 `.rd5` 储存用于搜索的道路拓扑、方向、骑行属性和高程数据。
- 桥隧明确禁骑时先尝试绕行，找不到可骑绕行时结束该段算路。检测到通行待核实的桥隧时，地图和侧栏高亮风险，GeoJSON 可保存草稿。FIT 和 GPX 受主进程导出检查约束。

### 算路架构

1. **选用路网**。正式算路优先使用内置或已缓存的路网。缺图时先尝试在线 [BRouter](https://github.com/abrensch/brouter)，按脚本内容复用自定义 `.brf`。每段最多发出 6 次公网算路 GET，含备用地址与复核。在线成功无需下载路网，失败后再按需补图并交给随包 Java 算路。途经点涉及隐私区或隐私配置无法读取时使用本地算路。
2. **先显示主线**。应用求解距离基准和策略候选，检查通行限制与安全绕行，再显示主线、里程、爬升和海拔剖面。明确禁骑的桥隧、禁止携车的轮渡和超出 250 公里限制的分段在出线前拦截。无需后台复核的分段直接完成。
3. **后台补齐**。标有「已出线，复核中」的路段允许继续编辑。应用按需核对桥隧、补充高德备选和国道方案。普通备选由用户选择，只有发现明确禁行或确认有更安全的风险路段绕行方案时才自动调整主线。分段被修改后，旧结果会被丢弃。复核期间暂缓 FIT 和 GPX 导出，复核结束后仍须通过通行检查。

配置高德 Web 服务 Key 后，中国大陆非隐私路段可使用高德普通自行车服务。如果在线 BRouter 不可用且本地补图失败，整段高德兜底会在出线前完成。

展开分段来源可查看路网、在线回退原因和高德复核状态。在「算路与缓存」中可配置备用地址，点击「测试在线 BRouter」分别查看 BRF 上传和 GET 算路耗时或失败原因。测试使用固定短程点位和距离策略，不发送当前路书坐标或高德 Key。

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
├── archive/go-routing-20261211/   # Go 引擎、四叉树设计和验证记录
├── e2e/                    # Playwright Electron 真实界面端到端测试
└── docs/                   # 架构设计方案、产品方向分析与功能测试规划
```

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

# 构建后运行本地算路、桌面交互和五点连续标点测试
npm run test:e2e
node e2e/app.e2e.mjs
node e2e/app.e2e.mjs --progressive-stress

# 打包 Windows 单文件便携版（dist/RoadPlan-Studio-1.1.0-Portable.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win:portable

# 打包 Windows 免安装目录版（dist/win-unpacked/RoadPlan Studio.exe）
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win:dir

# 打包 Windows NSIS 安装程序（dist/RoadPlan-Studio-Setup-1.1.0.exe）和便携版
$env:CSC_IDENTITY_AUTO_DISCOVERY="false"
npm run build:win -- --publish never
```

目录版的 EXE 和相邻资源共同运行。打开完整 `win-unpacked` 目录里的 `RoadPlan Studio.exe`。

### 真实路网复测

默认复测使用内置瓦片，在独立的临时配置中启动应用，清除构建机的 Java 环境变量并在断网条件下算路。传入 Windows 目录版程序可测打包后的运行环境，`--download` 增测台州瓦片首次下载和重启后的离线复用。

```powershell
npm run test:e2e -- --exe "dist/win-unpacked/RoadPlan Studio.exe" --download
```

### 缓存优先、在线补充与进程清理复测

```powershell
node e2e/brouter-delta-integrations.e2e.mjs "dist/win-unpacked/RoadPlan Studio.exe"
node e2e/brouter-process-lifecycle.e2e.mjs "dist/win-unpacked/RoadPlan Studio.exe"
```

集成复测模拟在线 BRouter、高德和瓦片服务，通过随包 BRouter 实际运行本地算路。

---

## 相关文档

- [实现方案文档](docs/design/个人自用骑行路线规划-实现方案.md)
- [产品方向分析](docs/product/RoadPlan-Studio-产品方向分析.md)
- [高强度功能测试规划](docs/test-plan/RoadPlan-Studio-功能测试规划.md)
- [桥隧、轮渡与随机路网实测优化日志](docs/test-plan/results/路线规划优化日志.md)
