# 路线规划算法细致分析

> 分析对象：Meridian 路线规划算法链路（profile 代价模型 → 算路引擎 → 风险审计 → 编排层）
> 分析方式：源码逐行阅读 + BRouter 解析器源码核对 + 数值模拟验证
> 代码基线：2026-12-10 工作树（profile 于当日 12:06 更新）
> 分析日期：2026-12-10

---

## 0. 结论摘要

### 算法链路总览

```
用户操作 (标点/拖拽/改偏好/加禁行点)
   ↓
编排层 useAppStore.ts
   ├─ 缓存查询 buildLegCacheKey (LRU 500)
   ├─ 竞态令牌 beginLegJob/isLegJobActive
   └─ computeLeg / recomputeLegsBatch
        ↓ IPC
算路引擎 brouter-service.ts
   ├─ 隐私脱敏 sanitizeWaypointsForOnlineRouting
   ├─ 分块 routeWithChunking (>3 途经点 → ≤3 点/块)
   ├─ 单段 routeSingleSpan
   │    ├─ 本地 127.0.0.1:17777 (优先)
   │    ├─ 在线自定义 profile (并发≤2, 可中止)
   │    ├─ 原生 profile 回退 (trekking / fastbike-asia-pacific)
   │    └─ 直连降级 (source='direct')
   └─ 风险审计 auditRouteRisks
        ├─ contraflow 逆行借道 (≥80m)
        ├─ tunnel 未核实隧道 (≥200m)
        ├─ bridge 跨江大桥 (≥600m)
        └─ steep 陡坡 (|坡度|≥8%, ≥200m)
   ↓
代价模型 resources/profiles/*.brf (BRouter 解释执行)
```

### 客观评价

**这是一个设计相当成熟的算路系统。** 几个值得肯定的设计：

| 设计 | 评价 |
| --- | --- |
| 双栈（本地/在线）+ 三级回退 | 可靠性设计到位 |
| 竞态令牌 `legJobTokenSeq` | 解决了异步算路的状态覆盖问题 |
| 风险审计与足迹联动 | `isCoveredByAcceptedSegments` 让"我走过的路"豁免审计，巧妙 |
| 隐私脱敏 + 本地拼接 | 起终点在家附近时不外发精确坐标 |
| 缓存存原始风险、读取时过滤 | 使已消除状态可动态恢复 |
| 分块无重叠无遗漏 | 已数值验证 n=4..8 全部正确 |

**发现的实质问题 6 个**（按严重度）：

| 编号 | 问题 | 严重度 | 性质 |
| --- | --- | --- | --- |
| A1 | `is_motor_tunnel`/`is_motor_bridge` 语义因 BRouter 右结合解析而偏离意图 | 高 | 选路质量 |
| A2 | 陡坡检测末尾窗口 <60m 被丢弃，导致 200–209m 陡坡漏检 | 中 | 风险漏报 |
| A3 | 审计只覆盖 trunk/primary 桥，secondary/tertiary 禁行桥漏判 | 中 | 安全漏报 |
| A4 | 缓存键不含隐私区，隐私区变更后命中旧缓存 | 中 | 隐私 |
| A5 | `computeRiskKey` 精度 11m，重新算路后已消除风险可能复活 | 低 | 体验 |
| A6 | 离线网格无覆盖检测，缺 rd5 时无提示 | 低 | 体验 |

---

## 1. 代价模型层（profile）

### 1.1 两个 profile 的代价对比

`cycling-main-road.brf`（大路优先）与 `cycling-frontage-first.brf`（辅路优先）的关键 `base_cost`：

| 道路类型 | 辅路优先 | 主路优先 | 主路/辅路 |
| --- | --- | --- | --- |
| trunk | 1.22 | 1.15 | 0.94x |
| primary | 1.12 | 1.02 | 0.91x |
| secondary | 1.05 | 1.08 | 1.03x |
| tertiary | 1.14 | 1.40 | 1.23x |
| residential | 1.32 | 1.65 | 1.25x |
| service | 2.20 | 2.80 | 1.27x |
| cycleway | 0.95 | 0.95 | 1.00x |
| motor_bridge | 2.40 | 2.20 | 0.92x |

**主路优先的惩罚梯度集中在 tertiary 及以下**（1.23–1.27x），对 secondary 几乎无约束（1.03x）。

### 1.2 主路优先在 secondary 面前约束力不足

数值模拟（`cost = length × costfactor`）：

| 场景 | 主路代价 | 辅路代价 | 辅路被选中的条件 |
| --- | --- | --- | --- |
| trunk 10km vs residential 12km | 11.50 | 19.80 | 辅路需 ≤7.0km（短 30%） |
| primary 10km vs tertiary 12km | 10.20 | 16.80 | 辅路需 ≤7.3km（短 27%） |
| primary 10km vs secondary 12km | 10.20 | 12.96 | 辅路需 ≤9.4km（短 6%） |
| **trunk 10km vs secondary 12km** | **11.50** | **12.96** | **辅路需 ≤10.6km（可长 6%）** |

**关键发现：`trunk`(1.15) 的代价高于 `secondary`(1.08)。** 这意味着一条 trunk 主路的代价系数比 secondary 辅路更高——若 secondary 路线短 6%，即使主路是最高等级的 trunk 也会被放弃。

**这与"主路优先"的产品定位存在张力。** 但需要说明：`is_motor_trunk` 分支（1.32）是对"多车道且无非机动设施"的**安全惩罚**，不是对 trunk 本身的惩罚。设计意图是合理的（避免让用户上快速路），只是数值上导致 trunk 反而不如 secondary 受欢迎。

**建议：** 若要强化主路优先，应把 secondary 从 1.08 上调至 1.20–1.25，使代价排序符合 `trunk < primary < secondary < tertiary` 的严格递增。当前 `primary(1.02) < secondary(1.08) < trunk(1.15)` 的排序中 trunk 位置异常。

### 1.3 A1：`is_motor_tunnel` / `is_motor_bridge` 语义偏离（高）

**根因：BRouter 表达式解析器无运算符优先级，严格右结合。**

我核对了 BRouter 源码 `BExpression.parseRaw`（GitHub `abrensch/brouter`）：

```java
// 二元运算符固定 nops = 2
exp.op1 = parse(ctx, level + 1, ...);
exp.op2 = parse(ctx, level + 1, null);
```

`and`/`or` 平权，各自递归解析操作数。因此：

```
a and b or c   →   a and (b or c)      // 不是 (a and b) or c
```

**profile 中的写法：**

```
assign is_motor_tunnel =
  and tunnel=yes
  and ( not has_nonmotor_facility )
  ( or highway=trunk|trunk_link
    or is_multi_lane
    and highway=primary|primary_link oneway=yes )
```

**从缩进推测的意图：**
```
tunnel=yes AND NOT has_nonmotor_facility
  AND ( trunk OR (is_multi_lane AND primary AND oneway) )
```

**实际解析结果（已用模拟器验证）：**
```
tunnel=yes AND NOT has_nonmotor_facility
  AND ( trunk OR (is_multi_lane OR (primary AND oneway)) )
```

**差异：** 中间的 `or` 使 `is_multi_lane` 成为**独立充分条件**，而非组合条件的一部分。

**误判场景：** 2 车道 tertiary 隧道，`maxspeed=80`，无非机动设施。
- `is_multi_lane = or lanes=3..8 maxspeed=60..120` → 因 `maxspeed=80` 命中 → true
- 意图判定：非机动车隧道（`highway != primary`）
- 实际判定：机动车隧道 → `initialclassifier = classifier_motor_tunnel` → `initialcost = 1800`、`base_cost = 6.5`
- 后果：实际可通行的低等级隧道被重罚

`is_motor_bridge` 存在同样问题（误判时 `base_cost` 从 tertiary 的 1.40 升至 2.20，代价上升 57%）。

**风险定级：中等偏高。** 误判方向是**安全保守**（倾向于避开），不会导致用户走上禁行路，但会造成不必要的绕行、里程增加，极端情况下触发直连降级。

**修复建议：** 用括号显式表达意图：

```
assign is_motor_tunnel =
  and tunnel=yes
  and ( not has_nonmotor_facility )
  ( or highway=trunk|trunk_link
    ( and is_multi_lane highway=primary|primary_link oneway=yes ) )
```

**附带问题：** `is_multi_lane` 定义为 `or lanes=3..8 maxspeed=60..120`，把"限速高"等同于"多车道"。城市主干道 `maxspeed=60` 很常见，2 车道的辅道也可能标 60，会被误判为多车道。建议拆分为两个独立变量：`is_multi_lane`（仅 lanes）与 `is_high_speed`（仅 maxspeed），分别用于不同判定。

### 1.4 profile 测试只验证字符串存在

`src/tests/brouter-profile.test.ts:25-58` 的验证方式：

```ts
expect(content).toContain('assign is_motor_tunnel =')
expect(content).toContain('highway=trunk|trunk_link')
expect(executableLines).not.toMatch(/service=frontage|junction=circular/)
```

**只检查关键字存在与禁用词缺失，不验证语义。** 因此 A1 这类解析语义问题无法被测试发现。

**建议：** 引入 BRouter 表达式解析器（可移植 `BExpression` 到 TS，或用 Java 子进程跑真实 profile），对关键判定做真值表测试。例如：

| tunnel | facility | highway | lanes | oneway | 期望 |
| --- | --- | --- | --- | --- | --- |
| yes | no | tertiary | 2 | no | false |
| yes | no | tertiary | 2 | no (maxspeed=80) | false |
| yes | no | primary | 3 | yes | true |
| yes | yes | primary | 3 | yes | false |

### 1.5 爬坡偏好注入

`applyClimbPreferenceToBrf` 用正则覆写四个参数：

| 档位 | uphillcost | uphillcutoff | downhillcost | downhillcutoff |
| --- | --- | --- | --- | --- |
| flat | 145 | 0.8 | 60 | 1.2 |
| balanced | 65（原值） | 1.5 | 35（原值） | 1.5 |
| climber | 18 | 3.5 | 15 | 2.5 |

实现正确（正则带 `^` 锚定 + `m` 标志，只替换行首赋值）。本地引擎会把三档预生成到 `profiles2/` 目录（`syncLocalProfiles`），在线则每次上传。

---

## 2. 算路引擎层

### 2.1 分块策略（已验证正确）

`routeWithChunking` 在 `waypoints.length > 3` 时切分为每块 ≤3 个点。数值验证：

| 途经点数 | 分块（索引区间） | 每块点数 |
| --- | --- | --- |
| 4 | (0,2), (2,3) | 3, 2 |
| 5 | (0,2), (2,4) | 3, 3 |
| 6 | (0,2), (2,4), (4,5) | 3, 3, 2 |
| 8 | (0,2), (2,4), (4,6), (6,7) | 3, 3, 3, 2 |

**无重叠、无遗漏**（相邻块共享一个端点，拼接时用坐标去重）。设计意图明确：避免长合并走廊触发 BRouter CPU 限制。

### 2.2 三级回退链

| 级别 | 触发条件 | 超时 | 说明 |
| --- | --- | --- | --- |
| 1. 本地 | `localRunning` | 预览 2.5s / 正式 12s | `127.0.0.1:17777`，隐私最优 |
| 2. 在线自定义 profile | 本地不可用 | 预览 4.2s / 正式 14s（>100km 24s） | 并发 ≤2，可中止 |
| 3. 原生 profile | 自定义 profile 超时/熔断，或跨度 >80km | 22s | `trekking` / `fastbike-asia-pacific` |
| 4. 直连 | 全部失败 | — | `source='direct'`，带 warning |

**profile 失效重试：** `ensureOnlineCustomProfile` 的缓存键为 `${mode}:${climbPref}`，profileid 被服务端淘汰时（404 或 `profile not found`）会清缓存重新上传一次。这个设计考虑了服务端回收 profile 的情况。

**回退时的 warning 处理：** 第 3 级回退会带 `'超长跨区路段已切换服务器高速路网模型算路'`，第 4 级带具体原因（熔断 / 无连通道路 / 无数据）。这一点比上一轮分析时的状态好——已不是完全静默。

### 2.3 并发与中止

| 机制 | 实现 |
| --- | --- |
| 在线并发 | `MAX_ONLINE_CONCURRENCY = 2`，`runWithOnlineSlot` 排队 + 等待时可被 abort |
| 预览中止 | `previewAbort` + 4.5s 硬超时 |
| 正式算路中止 | `activeRouteControllers: Map<requestKey, AbortController>`，同 key 新请求会 abort 旧请求 |
| 超时组合 | `AbortSignal.any([externalSignal, AbortSignal.timeout(ms)])` |

**设计完整。** 等待队列中的请求也能被 abort（`onAbort` 会从 `onlineWaiters` 移除），不会泄漏。

### 2.4 隐私脱敏与本地拼接

`sanitizeWaypointsForOnlineRouting` 的处理：

1. 起点/终点落在启用隐私区内 → 替换为区外坐标
2. 替换策略：优先用 `exitGates`（选离邻居最近的）；否则圆形按邻居方向投影到 `radius+40m`；多边形投影到 `maxRadius+40m` 并循环验证在区外（最多 4 次，步长 80m）
3. 记录 `startStub`/`endStub`（原始精确坐标），算路返回后**在本地拼接**回路线两端

**关键：精确坐标从未外发，stub 只在本地使用。** 拼接时还继承了相邻点的高程值。

**已验证：** `src/tests/brouter-profile.test.ts:304` 有完整测试，覆盖圆形（exitGate）、多边形投影、stub 拼接。

**注意：** 只有首尾途经点会被脱敏。**中间途经点落在隐私区内时也会被替换**（`sanitized[i]`），但**不会记录 stub**——只有 `i === 0` 和 `i === last` 才记录。这意味着中间途经点的原始坐标不会回到路线上，路线会绕开该点。这是合理的（隐私优先），但用户可能困惑"为什么路线不经过我标的点"。

### 2.5 A4：缓存键不含隐私区（中）

`buildLegCacheKey`（`useAppStore.ts:448`）：

```ts
return `${from.lon.toFixed(6)},${from.lat.toFixed(6)}->${to.lon.toFixed(6)},${to.lat.toFixed(6)}|${mode}|${currentClimbPreference}|${viaStr}|${nogoStr}`
```

包含：起终点、模式、爬坡偏好、途经点、禁行点。
**不含：隐私区、已消除风险集合。**

**隐私区问题：** 用户在算路后新增隐私区 → 缓存键不变 → 命中旧缓存 → 返回**未脱敏的旧路线**。

**实际影响评估：** 缓存命中时渲染层不发起 IPC 请求，因此**不会外发坐标**。风险是**显示层面不一致**：界面显示的路线仍经过隐私区，用户以为隐私区已生效。这是"隐私承诺与显示不符"，不是数据外泄。

**建议：** 隐私区变更时清空 `legCache`（现有代码在 6 处调用 `legCache.clear()`，如 `setClimbPreference`、`addNogoPoint` 等，隐私区变更应同样处理）。

**已消除风险问题：** 缓存存的是**未过滤的原始风险**（`setCachedLeg(..., { risks: rawRisks })`），读取时用 `filterDismissedRisks` 动态过滤。**这个设计是正确的**——已消除状态改变后无需清缓存。`restoreDismissedRisks` 可恢复。

### 2.6 A6：离线网格无覆盖检测（低）

`getStatus()` 只返回 `installedSegments: string[]`（文件名列表），**不检查当前路线是否落在已下载网格的覆盖范围内**。

**后果：** 用户下载了某个 5°×5° rd5，但规划的路线在其他区域 → 本地引擎算路失败 → 静默回退在线。用户不知道需要下载哪个网格。

**建议：** 根据起终点经纬度计算所需 rd5 文件名（BRouter 的命名规则是 `W5_N45.rd5` 这类 5° 分块），在算路前检查并提示"当前区域缺少离线数据，是否下载 X"。

---

## 3. 风险审计层

### 3.1 `auditRouteRisks` 的判定依据

审计依赖 BRouter 返回的 `messages` 数组（第 9 列是 WayTags 字符串），按累计距离映射到坐标切片。

| 风险 | 判定条件 | 阈值 | 足迹豁免 |
| --- | --- | --- | --- |
| contraflow | `reversedirection=yes` + (`oneway=yes` 或 `roundabout`)，或 `oneway=-1`；且无 `oneway:bicycle=no` | ≥80m | 否 |
| tunnel | `tunnel=yes` 且无 `bicycle=yes\|designated`、无 `cycleway=track\|lane\|shared_lane`、无 `highway=cycleway\|footway\|path` | ≥200m | 是 |
| bridge | `bridge=yes` + `highway=trunk\|trunk_link\|primary\|primary_link`，且无 `bicycle=yes\|designated`、无 `cycleway=track\|lane` | ≥600m | 是 |
| steep | 窗口坡度 ≥8%，累计 ≥200m | ≥200m | 否 |

**足迹豁免机制（`isCoveredByAcceptedSegments`）是亮点：** 若风险路段中点距离某条 `accepted` 足迹线段 ≤35m，则跳过该风险。逻辑是"我亲自骑过这段，说明可通行"。

### 3.2 A3：审计只覆盖 trunk/primary 桥（中）

`isMajorBridgeTags` 要求 `highway=trunk|trunk_link|primary|primary_link`。

**漏判场景：** 一座 `secondary` 或 `tertiary` 桥，实际禁止骑行但 OSM 未标 `bicycle=no` → **不触发审计**，用户不会收到任何提示。

**这正是"厦门大桥"类问题的核心：** 禁行判定完全依赖 OSM 标签。OSM 中 `bicycle=no` 的标注覆盖率在中国明显低于欧美，未标注不等于可通行。

**风险方向是漏报（不安全），比 A1 的误报更需关注。**

**建议：**
1. 扩大 `isMajorBridgeTags` 覆盖到 `secondary`，阈值按道路等级递减（trunk 600m / primary 600m / secondary 300m）
2. 增加"长桥无标签"启发式：`bridge=yes` 且长度 ≥500m 且无任何非机动设施标签 → 提示核实（不必阻止，仅提示）
3. UI 上明确标注"基于 OSM 标签推断，非官方禁行数据"

### 3.3 A2：陡坡检测末尾窗口丢弃导致漏检（中）

`detectSteepGradeRisks`（`geo.ts:351`）的窗口切分：

```ts
if (accDist >= 100 || i === coords.length - 1) {
  if (accDist >= 60 && ...) { /* 计算坡度 */ }
  winStart = i; accDist = 0
}
```

**问题：末尾窗口若不足 60m 会被静默丢弃。**

数值验证（顶点间距 30m，恒定 9% 坡度）：

| 真实陡坡长度 | 窗口切分 | 累计 | 是否触发（需 ≥200m） |
| --- | --- | --- | --- |
| 180m | 119.9 | 119.9m | 否（正确） |
| 190m | 119.9 | 119.9m | 否（正确） |
| **200m** | **119.9 + 59.9(丢弃)** | **119.9m** | **否 —— 漏检** |
| 210m | 119.9 + 89.9 | 209.8m | 是 |
| 250m | 119.9 + 119.9 | 239.8m | 是 |

**根因：** 真实 200m 的陡坡被切成 119.9m + 59.9m 两个窗口，后者因 `< 60m` 被丢弃，累计只有 119.9m，远低于 200m 阈值。

**影响范围：** 恰好落在 200–209m 区间的陡坡会漏检。发生概率不高（需要陡坡段长度恰好在此区间），但这是**风险漏报**。

**常规场景稳健性已验证：** 顶点间距 30m/5m/2m 三种密度下，1800m 的 10% 坡度均正确检出（覆盖率 98.2%–99.8%），无漏检。

**修复建议：** 末尾窗口不应丢弃，而是并入前一个窗口：

```ts
if (accDist >= 100 || i === coords.length - 1) {
  const isLast = i === coords.length - 1
  if (accDist >= 60 || (isLast && accDist > 0 && windows.length > 0)) {
    // 末尾不足 60m 时, 合并到上一窗口而非丢弃
  }
}
```

### 3.4 陡坡合并逻辑（发卡弯处理）

```ts
} else if (steepDist > 0) {
  if (gapDist + w.distM <= 150) {
    gapDist += w.distM; gapSlices.push(w.slice)   // 桥接 ≤150m 的平缓间隙
  } else {
    flushSteep()
  }
}
```

**设计意图正确：** 山区发卡弯之间常有短平缓段，若不桥接会把一个连续爬坡拆成多个碎片。但注意 `flushSteep` 时 `steepDist` **不包含**未桥接的 `gapDist`，所以里程统计偏保守。

**符号变化处理：** `steepSign !== sign` 时立即 flush，上坡转下坡不会合并。正确。

**`maxAbsGrade` 只记录窗口内的最大坡度**，合并后不重新计算，所以发卡弯场景下 `maxGradePct` 是各窗口最大值。合理。

### 3.5 A5：`computeRiskKey` 精度 11m（低）

```ts
return `${risk.kind}|${first[0].toFixed(4)},${first[1].toFixed(4)}|${last[0].toFixed(4)},${last[1].toFixed(4)}`
```

`toFixed(4)` 的分辨率：纬度 11.1m，经度（北纬 30°）9.6m。

**两个问题：**
1. **键冲突：** 两个不同的风险若首尾点相差 <11m，会产生相同键，用户消除一个会连带消除另一个。
2. **键漂移：** 同一路段重新算路，若几何偏移 >11m，键改变 → 已消除的风险复活。

**缓解现状：** `dismissedRiskKeys` 上限 `DISMISSED_RISKS_MAX`，持久化到 `localStorage` 的 `roadplan_dismissed_risks`。`planner-stress.test.ts:581` 有"persists dismissed risks across re-routes"的测试，说明重新算路后键稳定性在常见场景下可接受。

**建议：** 改用 5 位小数（~1.1m）并加入 `kind` + 里程，冲突概率更低；或改用 `computeGeometryHash` 的思路（起/中/终点 + 顶点数）。

---

## 4. 编排层

### 4.1 竞态控制（设计良好）

三层防护：

| 层级 | 机制 |
| --- | --- |
| 算路令牌 | `beginLegJob(legId)` 返回递增 token，完成时 `isLegJobActive(legId, token)` 校验 |
| IPC 请求键 | `requestKey = leg:${fromWpId}->${toWpId}`，同 key 新请求 abort 旧请求 |
| 预览代数 | `previewGenRef.current`，`myGen !== previewGenRef.current` 时丢弃结果 |

**`recomputeLegsBatch` 的兜底查找值得肯定：**

```ts
let li = curr.legs.findIndex((l) => l.id === legId)
if (li === -1) {
  li = curr.legs.findIndex(l => l.fromWaypointId === fromWpId && l.toWaypointId === toWpId)
}
```

按 id 找不到时退化为按起终点 ID 查找，避免 `reindexLegs` 改写 id 导致更新丢失。

**测试覆盖充分：** `planner-stress.test.ts` 有 3 个专门的竞态用例（`:672` 延迟完成、`:734` 慢腿不被快腿批次失效、`:143` 预览取消）。

### 4.2 重算逻辑已统一

上一轮分析指出的"6 处重复重算逻辑"**已重构**为 `recomputeLegsBatch`，现有 7 处调用（`942`、`1019`、`1052`、`1080`、`1095`、`1886`、`1992`），通过 `RecomputeBatchOptions` 的 7 个选项区分行为：

| 选项 | 作用 |
| --- | --- |
| `onlyCycling` | 只重算骑行模式腿 |
| `skipLockedLongVia` | 跳过锁定的长途经点腿 |
| `overrideMode` | 强制指定模式 |
| `bypassCache` | 绕过缓存 |
| `surfaceWarningToast` | 是否弹 warning |
| `toastOnErrorPrefix` | 错误提示前缀 |
| `mapViaCoords` | 转换途经点（反转时用） |

**这是本轮分析中确认已修复的问题。**

### 4.3 缓存设计

- LRU，上限 500（`LEG_CACHE_MAX`）
- 命中时 `delete` + `set` 刷新顺序，坐标深拷贝（`cloneCoords`）避免下游修改污染缓存
- 缓存存**未过滤**的原始风险，读取时动态过滤 → 已消除状态可变

**唯一缺陷是 A4（不含隐私区）。**

### 4.4 预览算路（拖拽改道）

`MapCanvas.tsx:240-320` 的实现：

| 机制 | 值 |
| --- | --- |
| 防抖 | 220ms |
| 距离阈值 | 移动 <15m 不发请求；移动 >25m 清除上次命中缓存 |
| 跨度上限 | >60km 只显示橡皮筋，不算路 |
| 代数校验 | `myGen !== previewGenRef.current` 丢弃过期结果 |
| 降级 | 算路失败时保留橡皮筋直线（`prevLocalCoords ?? rubberLines[0]`） |

**预览不做风险审计**（`finalizeGeoJsonRoute` 中 `if (isPreview) return {...}` 提前返回，不调 `auditRouteRisks`）。这是合理的性能权衡——拖拽时不需要完整审计。

**隐私区已正确传递：** `MapCanvas` 不传 `privacyZones`，但主进程 `IPC.ROUTE_PREVIEW` 处理器（`ipc-handlers.ts:280-286`）会从 store 读取并注入。**这个设计比让渲染层传更安全**（渲染层无法绕过）。

---

## 5. 关键流程

### 5.1 单次算路（`computeLeg`）

```
1. 缓存查询 (buildLegCacheKey) → 命中则返回(过滤已消除风险)
2. 构造 routePts: [from, ...viaCoords, to]
3. IPC computeRoute → 主进程:
   a. 校验坐标合法性 (有限值, |lon|≤180, |lat|≤90)
   b. 读取 accepted 足迹 + 启用隐私区
   c. brouter.route(...)
4. aborted → 返回 pending leg + aborted 标记
5. 风险处理: res.risks ?? (若有已消除集合则本地补算陡坡)
6. 过滤已消除风险
7. 标记 isDirectFallback (source='direct' 且为骑行模式)
8. 写缓存 (存原始风险; direct 结果不缓存, 渡轮/手绘除外)
```

**第 5 步的细节值得注意：** `res.risks !== undefined ? res.risks : (currentDismissedRiskSet.size > 0 ? detectSteepGradeRisks(res.coordinates) : undefined)` —— 当主进程未返回风险（预览或预计算路径）且存在已消除集合时，本地补算陡坡。这是为了让"已消除"过滤逻辑在无风险数据时也能生效。

### 5.2 批量重算（`recomputeLegsBatch`）

```
1. 收集 targetIndices ('all' 或指定索引)
2. 逐腿:
   a. 过滤: onlyCycling / skipLockedLongVia
   b. beginLegJob(legId) 取 token
   c. computeLeg(..., requestKey, {bypassCache})
   d. 校验 aborted || !isLegJobActive(legId, token)
   e. 首个 warning 弹 toast (shownWarningToast 去重)
   f. set(): 按 id 查找(兜底按起终点 ID) → 替换 → 同步 cuePoints 里程
3. Promise.all 等待全部完成
```

**`shownWarningToast` 去重：** 批量重算时只弹一次 warning，避免 30 条腿同时失败弹 30 个 toast。

### 5.3 途经点插入（`insertViaWaypoint`）

原位切分，零远程请求：把一条腿按新途经点切成两段，两段都复用原几何（`buildLegFromPrecomputedCoords`）。**代价是这两段只有陡坡风险，没有桥梁/隧道/逆行风险**——因为没有重新算路，也就没有 BRouter 的 `messages` 可审计。

这与上一轮分析指出的"预计算路径丢风险"是同一问题，当前仍未修复。

---

## 6. 问题汇总与建议

### 6.1 问题清单

| 编号 | 问题 | 位置 | 严重度 | 风险方向 |
| --- | --- | --- | --- | --- |
| A1 | `is_motor_tunnel`/`is_motor_bridge` 因右结合解析偏离意图，`is_multi_lane` 成独立充分条件 | `cycling-main-road.brf:47-61` | 高 | 误报（保守） |
| A2 | 陡坡末尾窗口 <60m 被丢弃，200–209m 陡坡漏检 | `geo.ts:373-380` | 中 | 漏报 |
| A3 | 审计只覆盖 trunk/primary 桥，secondary/tertiary 禁行桥漏判 | `brouter-service.ts:288-294` | 中 | 漏报 |
| A4 | 缓存键不含隐私区，隐私区变更后命中未脱敏旧路线 | `useAppStore.ts:448-465` | 中 | 显示不符 |
| A5 | `computeRiskKey` 精度 11m，键冲突与漂移 | `geo.ts:489-499` | 低 | 体验 |
| A6 | 离线网格无覆盖检测 | `brouter-service.ts:533-549` | 低 | 体验 |
| A7 | 预计算路径（途经点插入/合并）丢失桥梁/隧道/逆行风险 | `useAppStore.ts:624-659` | 中 | 漏报 |
| A8 | profile 测试只验证字符串存在，不验证语义 | `brouter-profile.test.ts:25-58` | 中 | 测试盲区 |
| A9 | 主路优先 profile 中 trunk(1.15) 代价高于 secondary(1.08) | `cycling-main-road.brf:118-123` | 低 | 定位偏差 |

### 6.2 修复优先级

**第一批（算法正确性，2–3 天）**

1. **A1** 用括号修正 `is_motor_tunnel`/`is_motor_bridge`/`is_motor_trunk`，拆分 `is_multi_lane` 为车道数与限速两个变量
2. **A2** 末尾窗口合并而非丢弃
3. **A8** 引入 BRouter 表达式解析器，对关键判定做真值表测试

**第二批（风险覆盖，3–5 天）**

4. **A3** 扩大桥隧审计覆盖到 secondary，等级递减阈值；增加"长桥无标签"启发式提示
5. **A7** 预计算路径补审计——需要 BRouter `messages`，方案二选一：
   - 途经点插入时重新算路（有网络开销，但风险完整）
   - 或从原腿的 `messages` 中按几何切分继承标签（复杂但零请求）
6. **A4** 隐私区变更时清缓存

**第三批（体验，2–3 天）**

7. **A6** 按起终点计算所需 rd5 文件名，缺数据时提示
8. **A5** `computeRiskKey` 提高精度到 5 位小数
9. **A9** 调整 secondary 代价，使排序严格递增

### 6.3 一个方法论建议

**profile 是可执行代码，不是配置文件。** 当前测试只验证字符串存在，等于对一段逻辑代码只做了 lint。

BRouter 的 `BExpression` 解析器是单文件 Java（约 400 行），逻辑清晰（无优先级、右结合、`not` 作用于整个剩余表达式）。**建议移植到 TS 放进 `src/shared/brf-parser.ts`**，这样可以：

- 对关键判定做真值表测试（A1 类问题会在写测试时暴露）
- 在 UI 中展示"为什么这条路被避开"（可解释性）
- 静态检查未使用的 lookup 变量、括号不匹配等

---

## 附录：核验方法

1. **BRouter 解析语义**：WebFetch 获取 `BExpression.java` 源码，确认 `parseRaw` 二元运算符 `nops=2`、操作数递归解析（无优先级、右结合）；用 Python 模拟解析器验证 profile 表达式的实际语义
2. **分块正确性**：Python 复现切分循环，验证 n=4..8 无重叠无遗漏
3. **陡坡检测**：Python 复现窗口切分与合并逻辑，测试顶点间距 30m/5m/2m 三种密度、坡长 180–300m 的边界行为
4. **代价对比**：提取两个 profile 的 `base_cost` 分支，量化倍率与选路影响
5. **风险键精度**：计算 `toFixed(4)` 在纬度/经度上的实际米数
6. **代码引用**：所有结论定位到具体文件行号

## 未覆盖范围

- **未实际运行 BRouter**：profile 语义基于源码解析规则推导，未用真实 OSM 数据验证误判率
- **未评估 A* 搜索性能**：BRouter 内部实现未分析
- **未验证 OSM 标签覆盖率**：A3 的实际漏判率需要真实数据抽样
- **未分析 `draft-generator.ts`**：足迹草线生成不属于规划算法链路
