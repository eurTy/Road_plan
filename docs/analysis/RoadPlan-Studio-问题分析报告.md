# RoadPlan Studio（迹路工作台）问题分析报告

> 分析对象：当前工作树（`git status` 显示 20 个文件未提交改动，较初始提交 +2982 / -390 行）
> 分析方式：源码实读 + 类型检查实跑 + 测试实跑 + 逐条核验历史结论
> 分析日期：2026-12-09

---

## 0. 结论摘要

### 客观基线

| 项目 | 结果 |
| --- | --- |
| 类型检查（`npm run typecheck`） | 通过，零错误 |
| 单元测试（`npx vitest run`） | 9 文件 / 31 用例全部通过，3.33s |
| 端到端测试（`e2e/app.e2e.mjs`） | 存在，单一大流程脚本，覆盖标点/拖拽/合并/6 种底图/弹窗 |
| 源码规模 | 40 个 TS/TSX 文件，约 1 万行 |

**这是一个工程质量明显高于平均水平的项目**：类型严格、测试全绿、错误处理有分级、并发算路有中止机制。下面的问题不是"写得差"，而是**产品结构层面的缺口**和**少数高危细节**。

### 与上一轮分析相比，已修复的问题

必须先讲清楚，避免重复劳动。以下上一轮标记为阻塞级的问题，**当前代码已修复**：

| 编号 | 问题 | 修复方式（已核验） |
| --- | --- | --- |
| ~~R1~~ | 脱敏 GPKG 泄露私有字段 | `footprint-exporter.ts:78-85` 现在 `DELETE FROM` 全部 8 张表（`privacy_zones`/`records`/`visits`/`journeys`/`decisions`/`releases`/`sources`/`footprint_segments`），再仅重建裁切后的公开片段 |
| ~~R2~~ | 撤回防复活可被算路降级绕过 | `draft-generator.ts:69-70` 改为**双 hash 校验**（routed hash + raw hash），任一命中即拒绝 |
| ~~R3~~ | 已撤回线段可被直接采纳 | `geopackage.ts:436` 在 `upsertSegments` 入口拦截 `status === 'withdrawn'` 或 `isGeometryWithdrawn(geomHash)` |
| ~~R4~~ | 快照回滚会复活已撤回线段 | `geopackage.ts:714-738` 回滚前先提取当前撤回决策，回滚后重新应用 |
| ~~R5~~ | `excluded` 状态无写入路径 | `geopackage.ts:582` 全段撤回时 `status = 'excluded'` |
| ~~R6~~ | 本地 BRouter 进程退出不清理 | `index.ts:69-74` `before-quit` 调用 `stopLocalServer()` |
| ~~R7~~ | 单元测试依赖真实外网 | 已改为离线（无真实 `fetch`），CI 稳定 |

**这说明项目在持续修问题。** 本报告聚焦仍然存在的问题。

### 问题分级总览

| 级别 | 数量 | 含义 |
| --- | --- | --- |
| P0 结构性 | 3 | 影响产品核心价值是否成立，发版前必须决策 |
| P1 高危 | 5 | 会导致用户数据、隐私或体验的实际损失 |
| P2 中等 | 6 | 影响可维护性、可靠性或合规 |
| P3 改进 | 5 | 优化项，可延后 |

---

## 1. P0 结构性问

### P0-1 核心功能没有资产沉淀：规划成果无法保存

**这是全部问题中最严重的一条，且与上一轮分析相比没有任何改善。**

**证据链：**

1. `migrations.ts` 共 11 张表，**全部服务于"足迹"**：`footprint_segments`、`journeys`、`sources`、`records`、`visits`、`decisions`、`releases`、`privacy_zones` + 3 张 GPKG 元数据表。**没有任何一张表存储路线规划。**

2. `src/shared/types.ts:304` 的 `ProjectStatePayload` 是主进程与渲染层之间唯一的状态契约，其字段为：
   ```
   filePath, fileSha256, journeys, records, segments,
   visits, decisions, releases, privacyZones
   ```
   **不含 `waypoints`、`legs`、`cuePoints`、`nogoPoints` 中的任何一个。**

3. `useAppStore.ts:2088-2094` 的 `getRoutePlan()` 返回硬编码 id：
   ```ts
   id: 'active_plan',
   ```

4. `useAppStore.ts` 中 `localStorage` 的全部用途（已逐条核验）：

   | 键 | 用途 |
   | --- | --- |
   | `roadplan_search_history` | 搜索历史 |
   | `roadplan_heatmap_tile_url` | 热力图瓦片地址 |
   | `roadplan_climb_pref` | 爬坡偏好 |
   | `roadplan_nogo_points` | 禁行点 |
   | `roadplan_amap_key` | 高德 Key |

   **没有任何一项与路线规划成果相关。**

**后果：** 用户关闭窗口或应用退出，路线、途经点、路点提示全部归零。撤销栈（`undoStack`，上限 24 步）同样只在内存。

**为什么这是 P0：** 产品定位是"路线规划为核心"。当前状态下核心价值**不可积累、不可复用、不可回溯**。用户每次都要从零开始，这直接决定产品能否被长期使用。足迹侧有完整的 GPKG 持久化，规划侧只有内存——两侧投入严重失衡。

**建议：** 新增 `route_plans` 表（含 `plan_id`、`name`、`waypoints_json`、`legs_json`、`cue_points_json`、`nogo_json`、`routing_mode`、`created_at`、`updated_at`），并在 `ProjectStatePayload` 中增加 `routePlans` 字段。这是所有后续规划能力（多方案对比、模板复用、导出历史）的前置条件。

---

### P0-2 行程（journey）功能有完整数据层，但用户完全无法使用

**证据链：**

| 层级 | 状态 |
| --- | --- |
| 数据库表 | 有（`migrations.ts:67` `CREATE TABLE journeys`） |
| 存储层读写 | 有（`geopackage.ts:218` `upsertJourney` 含 `ON CONFLICT DO UPDATE`） |
| 类型定义 | 有（`Journey` 接口） |
| IPC 通道 | **无**（`src/shared/ipc.ts` 全部通道中无任何 journey 相关） |
| Preload 暴露 | **无** |
| 渲染层引用 | **零**（`grep -rn "journey\|Journey" src/renderer/src` 返回空） |

**后果：** 一次导入的轨迹属于哪次出行、跨多天长途如何归组——这些信息在数据库里存在，但用户看不到、填不了、改不了。`upsertJourney` 的代码路径**没有任何调用者**，属于死代码。

**判断：** 这不是 bug，是**半成品功能**。要么补齐 UI（行程创建/编辑/筛选），要么明确从产品范围中移除并清理表结构。当前状态会持续误导后续开发者。

---

### P0-3 规划与足迹是两条互不相通的管道

**证据链：**

1. **导入 → 规划：无路径。** `track-importer.ts` 解析出的轨迹只能进入足迹草线层。`draft-generator.ts` 的 `generateDraftCandidates` 产出的是 `FootprintSegment`（足迹线段），**不是** `RouteLeg`（规划路段）。没有任何代码把 `FootprintSegment` 转换为 `RouteWaypoint` 或 `RouteLeg`。

2. **路书文件 → 规划：无路径。** `importTracksDialog` 处理的是"历史轨迹"，而 `exportRoute` 导出的是"规划路书"。**导出的 GPX/FIT 无法被本软件重新导入为规划骨架。** 用户无法"导入上次导出的路书继续编辑"。

3. **规划 → 足迹：唯一的单向连接。** 规划结果可以生成足迹草线，但反方向不通。

**后果：** 产品号称"二合一"，实际是两个独立工具装在一个窗口里。用户的历史足迹数据（最有价值的个人资产）无法为规划提供任何参考。

**建议：** 至少打通"路书导入为规划骨架"这条最短路径（P0），它能让产品形成闭环：规划 → 导出 → 骑行 → 导入 → 再规划。轨迹转可编辑草稿（P1）和历史足迹复用为锁定路段（P2）可延后。

**关键约束：** 三类数据不能共用存储。"我走过的证据"（足迹）和"我要走的计划"（路线）语义不同，混在一起会破坏足迹的证据属性与撤回锁定机制。

---

## 2. P1 高危问题

### P1-1 精确坐标外发境外服务

**证据链（`src/main/routing/` 下的硬编码域名）：**

| 服务 | 位置 | 发送内容 |
| --- | --- | --- |
| `brouter.de` | `brouter-service.ts:29` | 起终点精确经纬度（`lonlats=` 参数） |
| `overpass-api.de` | `overpass-service.ts:4` | 查询 bbox |
| `nominatim.openstreetmap.org` | `geocoder-service.ts:6` | 搜索关键词 + `center` 精确坐标 |
| `photon.komoot.io` | `geocoder-service.ts:7` | 同上 |
| `github.com` | `brouter-service.ts:30` | 下载 brouter.jar（无隐私数据） |

**冲突点：** 规格文档第 3 节明确"不发送原始私人的精确查询"。而算路必然要发送起终点坐标——这是功能本身的要求，无法回避。

**缓解现状：** 新增的本地离线 BRouter（`127.0.0.1:17777`）是正确方向，它能完全避免算路坐标外发。但需要用户手动下载 brouter.jar + `.rd5` 网格并安装 Java，**默认状态仍走在线服务**。

**建议：**
1. 算路结果明确标注数据来源（`local-brouter` / `online-brouter` / `direct` 已有该字段），让用户知道坐标是否外发。
2. 首次使用在线算路时给出一次性提示。
3. 地理编码的 `center` 参数（用于就近排序）在境内场景可考虑默认关闭。

---

### P1-2 底图默认使用境外瓦片源

**证据链（`src/shared/map-style.ts`）：**

| 底图 | 瓦片源 | 位置 |
| --- | --- | --- |
| OSM 矢量详图 | OpenFreeMap（OSM 数据，境外服务器） | 默认 |
| CyclOSM 骑行专图 | OpenFreeMap + 内置等高线 | — |
| Strava 风格热力图 | Positron + 自定义瓦片 URL | — |
| 卫星混合图 | `server.arcgisonline.com`（Esri，美国） | `map-style.ts:645` |
| OSM 栅格 | `tile.openstreetmap.org` | `map-style.ts:573` |
| 高德路网 | `webrd01.is.autonavi.com` | `map-style.ts:553`，**可选项而非默认** |

**问题：** 境内合规要求下，境外瓦片源存在风险。Esri 卫星图与 OpenFreeMap 都是境外服务。

**建议：** 明确目标市场。若面向国内用户，默认底图应改为高德或国内合规源，境外源降为可选项；若面向海外用户，当前配置合理但需在文档中说明。**这个决策会实质影响架构，不宜拖延。**

---

### P1-3 隐私区配置无效时不生效，且无任何提示

**证据链：**

1. `src/shared/geo.ts:98` 构建隐私多边形：
   ```ts
   if (zone.shapeType === 'polygon' && zone.coordinates.length >= 3) { ... }
   return null
   ```
   顶点数 < 3 时**静默返回 null**。

2. `geo.ts:123` 裁切时过滤掉 null：
   ```ts
   const polygons = zones.map(buildPrivacyPolygon).filter(p => p !== null)
   if (polygons.length === 0) return [coords2d]
   ```
   无效区域被静默丢弃，**裁切完全不生效**。

3. 保存路径**无任何校验**：`ipc-handlers.ts:189` 的 `PRIVACY_SAVE_ZONE` 直接 `store.savePrivacyZone(zone)`，无顶点数量检查。

4. 渲染层仅显示顶点数（`Modals.tsx:152`：`多边形 · ${z.coordinates.length} 顶点`），**不校验、不警告**。

**后果：** 用户画了一个 2 顶点的"多边形"（比如手滑少点一下），界面显示"多边形 · 2 顶点"，看起来已生效，实际隐私保护完全没有作用。**这是隐私功能中最危险的一类缺陷——用户以为被保护了，实际没有。**

**建议：** 三层防护——① 保存时校验（< 3 顶点拒绝保存并说明原因）② 裁切时对无效区域产生告警 ③ 隐私区列表用视觉标记区分"已生效 / 未生效"。

---

### P1-4 算路静默降级为直线，用户可能误以为路线有效

**证据链（`brouter-service.ts`）：**

`source: 'direct'` 在以下场景产生：
- `785` 行：输入校验失败
- `795` 行：本地服务不可用
- `859` 行：全部分块降级（`fallbackCount === totalChunks`）
- `977`、`1062`、`1080` 行：在线算路失败、超时、异常

而 `useAppStore.ts:714` 有这样的处理：
```ts
return res.aborted || res.source === 'direct' ? ([] as Coord[]) : res.coordinates
```

**判断：** store 侧确实把 `direct` 结果丢弃了（返回空数组），这是好的。但需要确认 UI 是否明确告知用户"算路失败"而非静默显示一条直线。`fallbackCount` 的统计（`823`、`846` 行）说明有部分降级的概念。

**建议：** 确认三件事——① 全部降级时是否显示错误提示而非空白 ② 部分降级（`fallbackCount > 0` 但未全降）时是否提示"部分路段未算路" ③ 导出前是否拦截含降级路段的路线。**导出含直线段的 GPX 到码表，用户会按错误路线骑行，这是实际安全风险。**

---

### P1-5 自定义 profile 上传失败时静默回退，核心策略可能悄悄失效

**证据链（`brouter-service.ts:594-616`）：**

```ts
try {
  const res = await fetchWithProxy(`${ONLINE_BROUTER_URL}/profile/${customId}`, { method: 'POST', body: brfContent, ... })
  if (res.ok) { ... return json.profileid }
} catch {
  // Fallback to trekking if custom profile upload is unavailable
} finally { ... }
return 'trekking'
```

**后果：** 用户选择"主路优先"或"辅路优先"，若 profile 上传失败（网络问题、brouter.de 限制、服务变更），会**静默改用 `trekking` 通用配置**。用户看到的仍是"主路优先"标签，实际算出来的是完全不同的策略。

**这比算路失败更隐蔽**：失败时至少有明显症状（无路线），而策略回退会让用户拿到一条"看起来正常但策略错误"的路线。

**建议：** 回退时必须通过 toast 或状态栏明确告知"自定义策略不可用，已改用通用策略"。同时在路线信息中记录实际生效的 profile id，导出时一并写入。

---

## 3. P2 中等问题

### P2-1 IPC 层与渲染层组件零测试覆盖

**证据：**

| 层级 | 测试覆盖 |
| --- | --- |
| 纯函数（`coords`/`geo`/`opacity`/`map-style`） | 有 |
| 存储层（`geopackage`） | 有（3 用例） |
| 导入/导出（`track-importer`/`route-exporter`/`footprint-exporter`） | 有 |
| 算路（`brouter-profile`/`planner-stress`） | 有（12 用例） |
| **IPC 处理器（`ipc-handlers.ts`，约 40 个通道）** | **零** |
| **React 组件（6 个 `.tsx`，约 5000 行）** | **零** |

`grep -l "ipc-handlers\|registerIpcHandlers\|ipcMain" src/tests/*.ts` 返回空。组件侧无 `@testing-library` 依赖。

**风险：** IPC 是主进程与渲染层的唯一边界，约 40 个通道全部无测试。参数校验、错误传播、状态一致性都无回归保护。`planner-stress.test.ts`（21KB，6 用例）覆盖了 store 的压力场景，是好信号，但它测不到跨进程契约。

**建议：** 至少为 IPC 层补一组契约测试（mock `ipcMain`，验证每个通道的入参校验与返回结构），成本低、收益高。

---

### P2-2 e2e 是单一大流程脚本，无法定位失败点

**证据：** `e2e/app.e2e.mjs` 共 22027 字节，`main()` 一个函数贯穿全流程，仅在结尾有一句汇总：
```
console.log('✅ E2E PASS: Rapid waypoint marking, isolation, drag, cue dedupe, merge, delete, all 6 basemaps, and modals verified with 0 runtime errors!')
```

**问题：**
1. 任何一个断言失败，整个脚本中断，无法知道哪些环节通过。
2. 无测试隔离——共用一个应用实例，前序操作的状态会影响后续断言。
3. 无失败截图、无步骤日志。
4. 依赖 mock BRouter 服务器与 stub 瓦片（`STUB_PBF`/`STUB_PNG`），覆盖的是"能跑通"而非"算得对"。

**建议：** 拆成独立用例（每个用例独立启动或重置状态），加失败截图与步骤级日志。Playwright 已引入（`playwright-core`），改造成本不高。

---

### P2-3 无数据库 Schema 版本迁移机制

**证据：** `migrations.ts` 全部使用 `CREATE TABLE IF NOT EXISTS`，**无 `schema_version` 表、无 `user_version` pragma、无 ALTER 迁移脚本**。

**后果：** 一旦需要给现有表加字段（比如给 `footprint_segments` 加 `confidence`），`CREATE TABLE IF NOT EXISTS` 不会生效，老用户的数据文件升级后要么缺字段导致运行时错误，要么需要手工处理。GPKG 规范本身有 `gpkg_contents` 但当前未用于版本管理。

**建议：** 在 P0-1 加 `route_plans` 表时**同时**引入版本机制（`PRAGMA user_version` + 顺序迁移脚本），避免二次返工。这是典型的"现在做成本 1，之后做成本 10"的项。

---

### P2-4 单文件规模过大，职责不单一

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `useAppStore.ts` | 2113 | 全部应用状态 + 算路编排 + 撤销栈 + 缓存 + 持久化 |
| `MapCanvas.tsx` | 1710 | 地图渲染 + 交互 + 底图切换 + 图层管理 |
| `brouter-service.ts` | 1103 | 本地进程管理 + 下载 + 在线算路 + 分块 + 降级 + profile 上传 |
| `PlannerSidebar.tsx` | 1026 | 规划侧全部 UI |

**风险：** `useAppStore.ts` 2113 行是最大的可维护性隐患。算路编排逻辑（`computeLeg`、`activeLegComputes`、`getCachedLeg`）与 UI 状态耦合，任何改动都需理解全局。

**建议：** 优先拆分 `useAppStore.ts`——把算路编排（并发控制、缓存、降级处理）抽为独立模块（如 `planner/routing-orchestrator.ts`），store 只保留状态与 action 绑定。`brouter-service.ts` 的本地进程管理与在线算路也可分离。

---

### P2-5 并发算路缺少全局版本号，理论上存在竞态

**证据：** `useAppStore.ts:260` 所有算路操作共用一个模块级集合：
```ts
const activeLegComputes = new Set<string>()
```

完成时的守卫（`763`、`830`、`891`、`944` 行）统一是：
```ts
if (resolved.aborted || !activeLegComputes.has(legId)) return
```

**分析：** `legId` 由 `fromWp.id` 和 `toWp.id` 构成（`nextLegId(\`leg_${fromWp.id}_${wp.id}\`)`），并用 `activeLegComputes.add(legId)` 去重。若同一对起终点被重复触发算路（`Set` 语义会合并），旧请求完成时 `has(legId)` 仍为 true，可能用**过期的算路结果覆盖新结果**。

**实际风险评估：** 现有 `legId` 去重 + `aborted` 标志在多数场景下能正确工作，`planner-stress.test.ts` 的 6 个用例也覆盖了并发场景且全部通过。**但缺少显式的请求序号（generation counter）是防御性缺口**——一旦未来引入"同一路段用不同参数重算"的场景，就会暴露。

**建议：** 引入单调递增的 `plannerMutationSeq`，算路返回后校验 `seq === currentSeq` 才写回。这是低成本加固。

---

### P2-6 静默错误处理偏多

**统计：** `useAppStore.ts` 19 处、`brouter-service.ts` 10 处形如 `catch {` / `// ignore` / `// Fallback` 的静默捕获。

**判断：** 不能一概而论。`localStorage` 读写失败忽略是合理的（隐私模式、配额满）。但算路、profile 上传、IPC 调用失败时静默，会导致 P1-4、P1-5 这类"错误被吞掉"的问题。

**建议：** 建立分级约定——用户可感知的操作（算路、导入、导出、保存）必须 `pushToast`；纯优化路径（缓存、预热、localStorage）可静默。逐条 review 这 29 处。

---

## 4. P3 改进项

### P3-1 地图匹配未实现，足迹草线可能落到错误道路

`draft-generator.ts` 中 `grep "match\|nearest\|snap\|interpolat"` 返回空——生成草线时依赖 BRouter 算路结果而非显式的地图匹配。

**风险场景：** 主路与辅路平行且常相距仅数米到数十米时，最近邻匹配会随机跳到辅路。若后续要基于个人足迹学习偏好（"我常走哪条路"），污染的匹配结果会直接导致错误的偏好推断。

**建议：** 若要做个人偏好学习，必须先实现 HMM 地图匹配；若不做，可暂缓但需记录此约束。

---

### P3-2 异常检测类型覆盖不全

`geo.ts:199-200` 实际只产出两类：
```ts
type: isExplicitPause ? 'timer_pause' : distM > 150 && dtSec > 10 ? 'tunnel_candidate' : 'timer_pause'
```

`analyzeTrackAnomalies` 的注释（`geo.ts:162-163`）提到"停表/飘移断点/隧道候选/短程城市轨迹/疑似室内或跑道"，但代码中：
- 静止飘移**被折叠而非标记为异常**（`geo.ts:215` 附近）
- 短程城市轨迹、疑似室内/跑道**无对应产出**

**建议：** 要么补齐检测逻辑，要么修正注释，避免文档与实现不符。

---

### P3-3 无铁路线种

`SegmentKind` 中无铁路/轨道类型。若用户导入跑步机、划船机、或非道路轨迹，无法正确归类。

---

### P3-4 Strava 热力图伴生窗口的合规与价值

`ipc-handlers.ts:302` 存在 `strava.com` 引用，`openStravaHeatmapWindow` 会打开伴生窗口。

**判断：** 该功能在核心链路上贡献低，且涉及第三方服务的使用条款。建议评估是否保留——若保留需确认合规性，若移除可减少维护面。

---

### P3-5 搜索无限流与缓存

`geocoder-service.ts` 使用 Nominatim（`geocoder-service.ts:6`）。已核验 `SearchBox.tsx` 是**显式提交而非输入即查**，符合 Nominatim 政策（禁止自动补全式查询）。但无请求缓存、无限流。

**建议：** 加一层 LRU 缓存（同一关键词 + 同一 center 不重复请求），既降低外部依赖压力，也提升响应速度。

---

## 5. 问题与产品定位的对应关系

把问题放回"路线规划为核心、路线导入为辅助"的定位下看，优先级会更清晰：

| 问题 | 对核心定位的影响 | 建议投入 |
| --- | --- | --- |
| P0-1 规划成果无法保存 | **致命**——核心价值不可积累 | 立即 |
| P0-3 规划与足迹管道不通 | **严重**——"二合一"定位不成立 | 立即（先做路书导入） |
| P2-3 无 Schema 版本机制 | 高——是 P0-1 的前置依赖 | 与 P0-1 同批 |
| P0-2 行程功能半成品 | 中——属于足迹侧，非核心 | 补齐或移除，需决策 |
| P1-3 隐私区静默失效 | 高——隐私承诺失效 | 立即（成本低） |
| P1-5 profile 静默回退 | 高——核心策略可能悄悄失效 | 立即（成本低） |
| P1-1 / P1-2 坐标外发与底图合规 | 高——合规风险 | 需先决策目标市场 |
| P2-1 IPC 零测试 | 中——回归风险 | 补契约测试 |
| P2-4 单文件过大 | 中——长期维护成本 | 随 P0-1 重构时拆分 |
| P3 系列 | 低 | 延后 |

**一个明显的失衡：** 足迹侧的持久化、审计、撤回锁定、隐私裁切、脱敏导出做得相当扎实（含快照回滚、几何哈希防复活）；而规划侧只有内存状态。**投入分布与"规划为核心"的定位是反的。**

---

## 6. 建议的修复顺序

### 第一批：低成本高收益（1–2 天）

1. **P1-3** 隐私区保存校验 + 无效标记（改动集中，风险低）
2. **P1-5** profile 回退时明确提示（加 toast）
3. **P1-4** 确认算路降级在 UI 与导出环节的拦截
4. **P2-5** 引入 `plannerMutationSeq` 加固竞态

### 第二批：核心结构（1–2 周）

5. **P2-3 + P0-1** Schema 版本机制 + `route_plans` 表 + `ProjectStatePayload` 扩展 + 自动保存
6. **P0-3** 路书导入为规划骨架（GPX/FIT → `RouteWaypoint`/`RouteLeg`）
7. **P2-1** IPC 契约测试

### 第三批：决策与治理

8. **P1-1 / P1-2** 确定目标市场 → 底图与地理编码合规路径
9. **P0-2** 行程功能：补齐 UI 或明确移除
10. **P2-4** 拆分 `useAppStore.ts` 与 `brouter-service.ts`
11. **P2-2** e2e 拆分为独立用例

---

## 7. 需要你决策的问题

| 编号 | 问题 | 为什么关键 |
| --- | --- | --- |
| Q1 | 目标市场是国内还是海外？ | 决定 P1-1/P1-2 的合规路径，影响架构 |
| Q2 | 规划成果是否需要跨设备同步？ | 决定 P0-1 是做本地持久化还是引入云同步 |
| Q3 | 行程功能是补齐还是移除？ | 决定 P0-2 的方向，避免继续投入死代码 |
| Q4 | 是否接受"规划侧持久化"优先于一切新功能？ | 决定第二批能否立即启动 |
| Q5 | 本地离线 BRouter 是否作为默认推荐路径？ | 决定 P1-1 的缓解力度（需要 Java + 手动下载，体验成本高） |
| Q6 | Strava 热力图伴生窗口是否保留？ | 涉及合规与维护面 |

---

## 附录 A：核验方法

本报告所有结论均基于实际执行的核验，未采用推测：

1. **客观基线**：实跑 `npm run typecheck`（通过）、`npx vitest run`（31/31 通过）
2. **已修复问题核验**：逐条 grep 定位到具体行号确认修复实现
3. **P0-1**：检查 `migrations.ts` 全部 `CREATE TABLE`、读取 `ProjectStatePayload` 完整定义、列举 `localStorage` 全部键
4. **P0-2**：`grep -rn "journey\|Journey" src/renderer/src` 返回空，确认 UI 零引用
5. **P1-3**：追踪 `buildPrivacyPolygon` → `clipLineByPrivacyZones` → `PRIVACY_SAVE_ZONE` 三处，确认无校验无提示
6. **P1-5**：读取 `ensureOnlineCustomProfile` 完整实现，确认 `catch` 后 `return 'trekking'`
7. **P2-1**：`grep -l` 检查测试文件是否引用 IPC 模块与组件渲染库
8. **P2-5**：读取 4 处算路完成回调的守卫条件

## 附录 B：本报告未覆盖的范围

- **未做真实运行验证**：未启动应用、未执行 e2e、未实际算路。所有结论基于静态代码分析 + 单元测试基线。
- **未评估 UI/UX 视觉与交互细节**：需实际运行截图才能判断。
- **未评估性能**：大文件导入、大范围算路、长时间运行的内存表现未实测（`planner-stress.test.ts` 有压力场景但仅 693ms）。
- **未评估打包产物**：`dist/` 与 `out/` 存在但未检查打包配置与产物完整性。
- **未逐条复核上一轮报告中的 D1–D43 全部缺陷**：仅核验了标记为阻塞级的 7 项，其余可能仍有部分存在。
