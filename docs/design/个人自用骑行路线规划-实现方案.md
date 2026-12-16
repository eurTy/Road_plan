# 个人自用骑行路线规划：实现方案

> 定位：个人自用、非商业化。核心诉求：**主路优先于辅路**；个人历史足迹作为规划参考；开源群体骑行者数据用于提升可通行性与安全性。
> 基线：Meridian v1.0.0 源码实读 + 开放数据源政策核查
> 日期：2026-12-07

---

## 1. 目标与范围

### 1.1 与现状的关系

| 项 | 现状 | 本方案 | 关系 |
| --- | --- | --- | --- |
| 默认算路策略 | `defaultRoutingMode: 'cycle-frontage'`（辅路优先） | **主路优先** | **反转默认值** |
| 主路优先 profile | `resources/profiles/cycling-main-road.brf` 已存在，干道 1.00 / service 2.8 / residential 1.65+ | 作为基线代价层 | **直接复用** |
| 足迹数据 | 完整 8 类实体 + GPKG 持久化 | 保留并新增 edge 级统计 | 扩展 |
| 算路实现 | BRouter（本地/线上）+ 三级降级 | 保留为候选生成器，新增自研代价层 | 叠加 |
| 轨迹导入 | FIT/GPX/TCX/ZIP + 异常分析 | 直接复用 | 复用 |

**关键结论：主路优先不需要新造轮子。** `cycling-main-road.brf` 已经是干道优先的代价模型（trunk/primary 多车道 1.00、secondary 1.06–1.15、tertiary 1.42、residential 1.65–2.10、service 2.8–3.6）。当前只是默认没选它。

### 1.2 "辅路不作为优化重点"的落地方式

**不要专门去识别"辅路"。** 辅路在 OSM 中通常表现为 `highway=service`、`unclassified`、`residential`，或与主路平行的 `cycleway`。只要按 `road_class` 整体降权，辅路自然被排到后面。这样做有三个好处：

1. 避免"辅路识别"这个高难度问题（需要判断平行关系、连通性、是否真正可骑）；
2. 与现有 profile 的代价表天然一致；
3. 辅路不是被禁止，只是权重靠后——当主路断路、施工或安全否决时仍可作为通路。

### 1.3 明确不做

- 不做通用活动管理（活动列表、日历、统计图表）。
- 不做无人审核的自动地图匹配用于**足迹核验**（规格第 3 节禁止）。**但规划侧允许自动匹配**——两者语义不同：规划侧产出的是"参考建议"，足迹核验产出的是"经过事实"。这个区分必须在代码层面隔离（不同模块、不同存储、不同字段命名）。
- 不使用 Strava 热力图瓦片或 Metro 数据（非开放，且规格禁止导出/复制/重建）。
- 不做实时路况、语音导航、社交分享。

---

## 2. 数据源可行性：必须先接受的现实

我核查了各开放数据源的真实状态，结论比预期保守：

| 数据源 | 真实状态 | 许可 | 结论 |
| --- | --- | --- | --- |
| **OSM 道路标签** | GeoFabrik 提供中国区域 extract，Overpass 可按 bbox 查询，持续更新 | ODbL | **唯一可靠的主数据源** |
| **OSM 公开 GPS 轨迹** | `robots.txt` 明确 `Disallow: /traces/tag/` 与 `/traces/page/`（禁止抓取列表页）；API 返回匿名化数据且限流；`planet.osm.org/gps/` 目录时间戳为 2022-11-20，与 `historical-shapefiles`、`redaction-period` 等归档目录一致，**疑似已停止更新** | ODbL | **不可作为主数据源**，仅可小范围补充 |
| 城市骑行计数（Dublin / NYC / Seattle） | 开放、含坐标与时间序列 | CC BY / 开放政府许可 | 点状覆盖、均在境外，**国内无用** |
| 事故数据（德国 Unfallatlas / 英国 STATS19） | 开放、含坐标与严重度 | 开放许可 | **国内无用**；国内无坐标级开放事故数据 |
| Strava 热力图 / Metro | 专有、需商业合作 | 专有 | **明确排除** |

### 2.1 由此得出的三条设计前提

1. **"全体骑行者足迹"在国内只能近似构造。** 主干是 OSM 道路标签（社区共建的"骑行者实际走哪"的间接信号），辅以 OSM 公开轨迹点（若能获取）和自己收集的车友轨迹。
2. **所有群体信号必须带 `confidence` 字段。** 数据不完整是常态，不是异常。缺失时绝不能填 0——填 0 会被当作"没人骑 = 不可通行"，这是最危险的错误推断。
3. **安全性评估在国内主要靠代理指标（道路属性推断），不是实测事故数据。** UI 上必须如实标注这一点，不能让用户误以为是实测风险。

---

## 3. 数据结构

设计原则：**所有信号统一落到 edge（路网边）粒度**。这是整个方案的地基——个人足迹、群体热度、安全信号、可通行性规则，全部以 `edge_id` 为外键。融合、评分、解释都因此变成简单的表连接。

### 3.1 分层总览

```
L1 路网基础层   edge / node / edge_tag          —— OSM 派生，几何与属性
L2 群体足迹层   crowd_edge_stat / crowd_source  —— 热度、方向、季节、置信度
L3 个人足迹层   personal_ride / personal_ride_match / personal_edge_stat
L4 安全信号层   safety_signal / safety_edge_stat
L5 可通行性层   passability_rule / passability_edge_stat
L6 评分缓存层   edge_score（可重建，缓存用）
L7 规划产物层   plan / plan_leg / plan_explain
L8 偏好与反馈   pref_param / plan_feedback / edge_override
```

### 3.2 L1 路网基础层

```sql
CREATE TABLE node (
  node_id            INTEGER PRIMARY KEY,   -- 内部稳定 id（非 OSM node id）
  osm_node_id        INTEGER,
  lon REAL NOT NULL, lat REAL NOT NULL,
  degree             INTEGER NOT NULL,      -- 连出边数
  is_junction        INTEGER NOT NULL,      -- degree >= 3
  junction_class     TEXT,                  -- signal / roundabout / plain / gate
  junction_risk      REAL,                  -- 0..1 复杂度风险（见 §7.4）
  snapshot_id        TEXT NOT NULL
);

CREATE TABLE edge (
  edge_id            INTEGER PRIMARY KEY,
  osm_way_id         INTEGER NOT NULL,
  from_node          INTEGER NOT NULL REFERENCES node(node_id),
  to_node            INTEGER NOT NULL REFERENCES node(node_id),
  geom               BLOB NOT NULL,         -- WKB LineString, WGS84
  length_m           REAL NOT NULL,
  bearing_deg        REAL,

  -- 归一化分级（关键字段）
  road_class         TEXT NOT NULL,         -- arterial / secondary / tertiary / residential
                                             -- / service / cycleway / path / track / other
  is_frontage_like   INTEGER NOT NULL DEFAULT 0,  -- 低等级且与高等级路平行（仅作提示，不参与主权重）

  -- 通行约束
  is_oneway          INTEGER NOT NULL DEFAULT 0,
  oneway_bicycle     TEXT,                  -- yes / no / null（null 表示按 is_oneway）
  bicycle_access     TEXT NOT NULL,         -- yes / designated / permissive / dismount / no / unknown
  access             TEXT,

  -- 可通行性属性
  surface            TEXT, surface_class    TEXT,   -- paved / unpaved / unknown
  smoothness         TEXT, tracktype        TEXT,
  width_m            REAL, lanes             INTEGER,
  maxspeed           INTEGER, speed_source   TEXT,   -- tagged / inferred_by_class / unknown
  lit                TEXT,                  -- yes / no / unknown
  is_bridge          INTEGER DEFAULT 0, is_tunnel INTEGER DEFAULT 0, layer INTEGER DEFAULT 0,
  is_steps           INTEGER DEFAULT 0, is_ford INTEGER DEFAULT 0,

  -- 自行车设施
  cycleway_kind      TEXT,                  -- separate / track / lane / share_busway / none / unknown

  -- 坡度（由高程数据派生）
  grade_pct_mean     REAL, grade_pct_max     REAL, ascent_m REAL, descent_m REAL,

  name TEXT, ref TEXT, region_id TEXT,
  osm_version        INTEGER, osm_timestamp  TEXT,
  snapshot_id        TEXT NOT NULL
);
CREATE INDEX idx_edge_from ON edge(from_node);
CREATE INDEX idx_edge_to   ON edge(to_node);
CREATE INDEX idx_edge_way  ON edge(osm_way_id);
CREATE INDEX idx_edge_class ON edge(road_class);
```

**`road_class` 归一化映射表**（实现时直接用）：

| OSM highway | road_class | 说明 |
| --- | --- | --- |
| trunk / trunk_link / primary / primary_link | `arterial` | 主路骨架 |
| secondary / secondary_link | `secondary` | 次干道，仍属主路体系 |
| tertiary / tertiary_link | `tertiary` | 支路 |
| unclassified / residential / living_street | `residential` | 居住区道路 |
| service | `service` | 含辅路、巷道、停车场通道 |
| cycleway / bicycle_road=yes / bicycle=designated | `cycleway` | 独立自行车设施 |
| footway / path / pedestrian / track | `path` / `track` | 视 bicycle 标签再细分 |
| motorway / motorway_link / proposed / construction / abandoned | `other` | 默认排除 |

### 3.3 L2 群体足迹层

```sql
CREATE TABLE crowd_source (
  source_id      TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,   -- osm_trace / osm_tag / counter / manual_upload
  license        TEXT NOT NULL,   -- ODbL / CC-BY / self
  attribution    TEXT NOT NULL,
  fetched_at     TEXT NOT NULL,
  snapshot_id    TEXT,
  coverage_bbox  TEXT,            -- JSON [minLon,minLat,maxLon,maxLat]
  note           TEXT
);

CREATE TABLE crowd_edge_stat (
  edge_id             INTEGER PRIMARY KEY REFERENCES edge(edge_id),
  trace_count         INTEGER NOT NULL DEFAULT 0,   -- 匹配到的轨迹段数
  contributor_count   INTEGER NOT NULL DEFAULT 0,   -- 去重贡献者数（防单人刷量）
  forward_count       INTEGER NOT NULL DEFAULT 0,
  backward_count      INTEGER NOT NULL DEFAULT 0,
  last_seen_date      TEXT,
  monthly_json        TEXT,          -- 12 个月分布，用于季节性判断
  speed_p50           REAL, speed_p85 REAL,
  source_mix          TEXT NOT NULL, -- JSON: {osm_trace: n, osm_tag: n, counter: n}
  confidence          REAL NOT NULL, -- 0..1，见 §3.9
  updated_at          TEXT NOT NULL
);
```

`contributor_count` 是防刷关键：10 条轨迹来自同一个人，不等于"很多人在骑"。热度一律用 `contributor_count` 而非 `trace_count`。

### 3.4 L3 个人足迹层

```sql
CREATE TABLE personal_ride (
  ride_id        TEXT PRIMARY KEY,
  file_name      TEXT NOT NULL,
  file_sha256    TEXT NOT NULL UNIQUE,   -- 幂等去重键
  file_format    TEXT NOT NULL,          -- fit / gpx / tcx / zip
  sport          TEXT,
  started_at     TEXT, ended_at TEXT,
  raw_distance_m REAL,
  device         TEXT,
  imported_at    TEXT NOT NULL,
  match_status   TEXT NOT NULL,          -- pending / matched / partial / failed
  match_confidence REAL,
  anomalies_json TEXT
);

CREATE TABLE personal_ride_match (
  ride_id     TEXT NOT NULL REFERENCES personal_ride(ride_id),
  seq         INTEGER NOT NULL,          -- 沿轨迹的边序
  edge_id     INTEGER NOT NULL REFERENCES edge(edge_id),
  direction   INTEGER NOT NULL,          -- 1 正向 / -1 反向
  offset_m    REAL NOT NULL,             -- 距轨迹起点的累计距离
  confidence  REAL NOT NULL,             -- 该段匹配置信度
  is_bridge   INTEGER NOT NULL DEFAULT 0,-- 是否为填补缺口的推断段
  PRIMARY KEY (ride_id, seq)
);

CREATE TABLE personal_edge_stat (
  edge_id        INTEGER PRIMARY KEY REFERENCES edge(edge_id),
  ride_count     INTEGER NOT NULL DEFAULT 0,
  forward_count  INTEGER NOT NULL DEFAULT 0,
  backward_count INTEGER NOT NULL DEFAULT 0,
  first_seen     TEXT, last_seen TEXT,
  monthly_json   TEXT,
  avg_speed      REAL,
  last_ride_id   TEXT
);
```

### 3.5 L4 安全信号层

```sql
CREATE TABLE safety_signal (
  signal_id   TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,   -- accident / proxy_speed / proxy_lanes / proxy_facility
                               -- / junction / bridge_tunnel / lighting / user_report
  lon REAL, lat REAL,
  edge_id     INTEGER REFERENCES edge(edge_id),
  severity    REAL NOT NULL,   -- 0..1，1 最严重
  weight      REAL NOT NULL,   -- 该信号在安全分中的权重
  occurred_at TEXT,
  source_id   TEXT REFERENCES crowd_source(source_id),
  confidence  REAL NOT NULL
);

CREATE TABLE safety_edge_stat (
  edge_id       INTEGER PRIMARY KEY REFERENCES edge(edge_id),
  safety_score  REAL NOT NULL,  -- 0..1，1 最安全（见 §7）
  confidence    REAL NOT NULL,
  components_json TEXT NOT NULL,-- 各分项得分与是否缺失，供解释层使用
  accident_count INTEGER DEFAULT 0,
  updated_at    TEXT NOT NULL
);
```

### 3.6 L5 可通行性层

```sql
CREATE TABLE passability_rule (
  rule_id     TEXT PRIMARY KEY,
  edge_id     INTEGER REFERENCES edge(edge_id),
  osm_way_id  INTEGER,                    -- 可先按 way 粗粒度挂载
  kind        TEXT NOT NULL,              -- closed / construction / seasonal / steps
                                          -- / ford / dismount / private / oneway_violation
  effect      TEXT NOT NULL,              -- block / heavy_penalty / warn
  valid_from  TEXT, valid_until TEXT,     -- 临时规则必须带有效期
  source      TEXT NOT NULL,              -- osm_tag / user / inferred
  confidence  REAL NOT NULL,
  note        TEXT
);

CREATE TABLE passability_edge_stat (
  edge_id          INTEGER PRIMARY KEY REFERENCES edge(edge_id),
  passable         INTEGER NOT NULL,      -- 1 可通行 / 0 不可通行
  pass_factor      REAL NOT NULL,         -- 代价乘子，>=1；不可通行时为 INF
  confidence       REAL NOT NULL,
  reasons_json     TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
```

### 3.7 L6 评分缓存层（可重建）

```sql
CREATE TABLE edge_score (
  edge_id        INTEGER PRIMARY KEY REFERENCES edge(edge_id),
  mode           TEXT NOT NULL,           -- efficiency / balanced / safety
  total_factor   REAL NOT NULL,           -- 各项乘子之积
  class_factor   REAL NOT NULL,
  pass_factor    REAL NOT NULL,
  safety_factor  REAL NOT NULL,
  crowd_factor   REAL NOT NULL,
  personal_factor REAL NOT NULL,
  computed_at    TEXT NOT NULL,
  params_hash    TEXT NOT NULL            -- 参数变更即失效
);
```

**这是纯缓存**，任何时候都可以从 L1–L5 重算。`params_hash` 保证权重参数一改，缓存自动失效。

### 3.8 L7 / L8 规划产物与偏好

```sql
CREATE TABLE plan (
  plan_id TEXT PRIMARY KEY, name TEXT NOT NULL,
  mode TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  total_distance_m REAL, total_ascent_m REAL, total_descent_m REAL,
  est_duration_s REAL,
  edge_count INTEGER, high_risk_edge_count INTEGER,
  crowd_coverage_pct REAL,    -- 路线中有群体数据支撑的里程占比
  params_json TEXT NOT NULL   -- 生成时使用的全部权重参数，可复现
);

CREATE TABLE plan_leg (
  plan_id TEXT NOT NULL REFERENCES plan(plan_id),
  seq INTEGER NOT NULL, edge_id INTEGER NOT NULL REFERENCES edge(edge_id),
  direction INTEGER NOT NULL, distance_m REAL NOT NULL,
  turn_cost REAL, cum_distance_m REAL NOT NULL,
  PRIMARY KEY (plan_id, seq)
);

CREATE TABLE plan_explain (
  plan_id TEXT NOT NULL, seq INTEGER NOT NULL,
  factor_kind TEXT NOT NULL,   -- class / pass / safety / crowd / personal / turn
  factor_value REAL NOT NULL, reason TEXT NOT NULL,
  PRIMARY KEY (plan_id, seq, factor_kind)
);

CREATE TABLE pref_param (
  key TEXT PRIMARY KEY,        -- 如 safety_weight / explore_mode / night_mode
  value REAL NOT NULL,
  source TEXT NOT NULL,        -- manual / learned
  updated_at TEXT NOT NULL
);

CREATE TABLE edge_override (
  edge_id INTEGER PRIMARY KEY REFERENCES edge(edge_id),
  action TEXT NOT NULL,        -- force_include / force_exclude / accept_risk
  reason TEXT, created_at TEXT NOT NULL
);

CREATE TABLE plan_feedback (
  plan_id TEXT NOT NULL, edge_id INTEGER, action TEXT NOT NULL,
  ts TEXT NOT NULL, note TEXT
);
```

### 3.9 confidence 的统一定义

所有信号共用一套置信度语义，避免各模块各自解释：

| 区间 | 含义 | 融合时的处理 |
| --- | --- | --- |
| `0.0` | 完全未知（无任何数据） | **不参与加权**，权重重分配给其他分项 |
| `0.0–0.4` | 弱证据（推断、单点、过期） | 参与但降权 |
| `0.4–0.8` | 中等证据（标签明确、样本量小） | 正常参与 |
| `0.8–1.0` | 强证据（多样本、近期、交叉验证） | 正常参与，可作为否决依据 |

**核心规则：`confidence = 0` 与"得分为 0"是两件事。** 前者表示不知道（跳过），后者表示明确很差（惩罚）。混淆这两者会产生"没人骑所以不安全"这类错误推断。

---

## 4. 数据导入与融合

### 4.1 路网构建（一次性 + 定期更新）

```
OSM 区域 extract (GeoFabrik .osm.pbf)
  → osmium 过滤 highway=* 且非 motorway
  → 按 way 拆分为 edge（节点交点处切分），保留 way 级属性
  → 归一化 road_class / bicycle_access / cycleway_kind / surface_class
  → 计算 length_m、bearing、grade（接合高程数据，如 SRTM/Copernicus DEM）
  → 写入 node / edge
  → 触发 passability_edge_stat 与 safety_edge_stat 首次计算
```

**更新策略**：每月或按需重新导入。导入时用 `snapshot_id` 标记版本；因为 edge_id 是内部稳定 id 而非 OSM id，重新导入会改变 edge_id，所以**必须在导入前导出"个人足迹的 edge 锚点"**（见 §4.2 的重映射机制）。

### 4.2 个人轨迹导入流程

```
文件（FIT/GPX/TCX/ZIP）
  ↓ ① 解析与去重          复用 src/main/io/track-importer.ts
  ↓ ② 清洗与分段          复用 analyzeTrackAnomalies（停表/漂移/隧道/室内）
  ↓ ③ 地图匹配            新建 matcher（规划侧，允许自动吸附）
  ↓ ④ 置信度过滤          低置信段不计入统计
  ↓ ⑤ 幂等写入            按 file_sha256 去重
  ↓ ⑥ 增量更新统计        personal_edge_stat
```

**关于 ③ 地图匹配的实现选择**：

| 方案 | 优点 | 缺点 | 建议 |
| --- | --- | --- | --- |
| 最近边贪心 | 极简 | 平行路（主路/辅路）会乱跳——**恰好是本场景最致命的** | 不采用 |
| HMM + Viterbi | 成熟、可解释、能处理平行路 | 需调参，路口处可能误判 | **采用** |
| 完整最短路约束匹配 | 精度高 | 复杂度高，缺测段会强行补线 | 局部用于缺口填补 |

**必须用 HMM 的理由**：主路优先场景下，主路与辅路常常平行且相距仅几米到几十米。贪心最近邻会在线路密集处随机跳到辅路，直接污染 `personal_edge_stat`，进而让"个人偏好"学到错误结论。HMM 的转移概率（基于路网距离与轨迹距离的偏离度）能保证匹配结果在拓扑上连续。

**置信度计算**（每段独立）：
```
conf = w1 × emission_score + w2 × transition_score + w3 × speed_consistency
```
- `emission_score`：轨迹点到候选边的垂直距离衰减（如 30m 内 1.0，60m 外 0）
- `transition_score`：相邻边之间路网距离与轨迹距离的偏离度
- `speed_consistency`：按 road_class 推断的合理速度区间与实际速度的吻合度

阈值：`conf < 0.5` 的段标记 `is_bridge=0` 且**不计入** `personal_edge_stat`；`0.5–0.7` 计入但降权；`> 0.7` 正常计入。

**重映射机制（路网更新后）**：个人足迹不能因为 edge_id 变化而失效。做法是在 `personal_ride_match` 之外保留一份**几何锚点**（每段的起止坐标 + 中点），路网更新后用锚点重新匹配到新 edge_id。这个细节不做，个人足迹会在第一次路网更新时全部丢失。

### 4.3 群体数据导入流程

```
A. OSM 道路标签（主源）
   Overpass / extract → 已随路网构建进入 edge 表
   → 派生"标签热度"：cycleway / bicycle=designated / cycleway=track 等
     标记为 crowd_edge_stat.source_mix 中的 osm_tag，confidence = 0.6

B. OSM 公开轨迹点（补充，可选）
   按小 bbox 逐块获取（遵守 robots.txt 与 API 限流，只取点不抓列表页）
   → 重建为轨迹段（按时间间隔与距离阈值切分）
   → 走与个人轨迹相同的匹配流程
   → 写入 crowd_edge_stat，按贡献者去重
   → confidence 依据样本量：contributor_count >= 5 → 0.7；>= 20 → 0.85

C. 自收集车友轨迹（可选）
   手动导入若干 GPX，走同一流程，license = self
```

**B 的现实提醒**：如 §2 所述，`planet.osm.org/gps/` 疑似停更、列表页禁止抓取、API 匿名化。这一路只能作为"能拿到多少算多少"的补充。**方案不能依赖它。** 若最终拿不到，群体信号就退化为纯 OSM 标签推断，此时 `crowd_edge_stat.confidence` 普遍为 0.6，安全与热度评估的说明文案必须相应调整。

### 4.4 融合规则

**规则 1：统一到 edge 粒度。** 所有信号以 `edge_id` 关联，融合退化为表连接，无需空间运算。

**规则 2：归一化方向一致。** 每个信号转成"越大越好"的 `[0,1]` 分数，或"代价乘子 ≥1"。禁止混用两种方向。

**规则 3：缺失 ≠ 零。** 缺失信号 `confidence=0`，权重重分配给其余分项：
```
final = Σ (w_i × s_i × c_i) / Σ (w_i × c_i)     其中 c_i 为该分项 confidence
```
若所有分项 `c_i = 0`，该边标记为 `unknown`，使用 `road_class` 的保守默认值，并在 UI 标注"数据不足"。

**规则 4：个人 vs 群体冲突时，个人优先但保留分歧。**
- 个人骑过多次、群体热度为零 → 判定为"个人偏好路线"，`personal_factor` 奖励，`crowd_factor` 按 `confidence=0` 跳过（不惩罚）。
- 个人骑过、群体显示高风险 → **不自动否决**。理由：个人数据是自己的实际选择，样本虽小但直接相关。处理方式是标记 `divergence` 并在规划结果中提示"你常走此路，但群体数据显示风险较高"，由用户决定。
- 个人从未骑过、群体热度高 → 正常按群体权重处理。

**规则 5：群体内部冲突不互相抵消。** 热度高但事故多，是两个独立维度：`crowd_factor` 奖励合理性，`safety_factor` 惩罚风险。**不做加权平均抵消**——那样会得出"又热又危险所以中性"的错误结论。正确做法是让两者分别生效，由安全否决机制（§5.4）处理极端情况。

**规则 6：时效性衰减。** 信号按时间衰减：
```
c_effective = c × exp(-ln(2) × age_days / half_life)
```
建议半衰期：个人足迹 365 天，群体热度 180 天，事故信号 365 天，临时施工规则按 `valid_until` 硬失效。

---

## 5. 优先级与权重策略

### 5.1 代价函数

```
cost(e) = length_m(e) × F_class(e) × F_pass(e) × F_safe(e) × F_crowd(e) × F_personal(e)
          + Σ turn_cost(node_i → node_j)
```

乘法组合的好处：各因子可独立调参、可独立解释（`plan_explain` 逐项记录），且不会出现"某项极大值被其他项稀释"的问题。所有因子下限为 0.4（防止奖励过度导致绕远路），上限 10000（等同硬排除）。

### 5.2 F_class：主路优先的基线代价

直接沿用 `cycling-main-road.brf` 已验证的数值：

| road_class / 条件 | F_class | 说明 |
| --- | --- | --- |
| `arterial` 且多车道（lanes≥3 或 maxspeed≥60） | **1.00** | 基准，主路骨架 |
| `arterial` 其他 | 1.02–1.03 | |
| `arterial` 且 bridge/tunnel | 1.18 | 桥隧段略降权 |
| `secondary` 多车道 | 1.06 | |
| `secondary` 其他 | 1.15 | |
| `cycleway`（独立自行车道） | 1.15 | 设施好，仍优先于支路 |
| `tertiary` | 1.42 | |
| `residential` 双车道 | 1.65 | |
| `residential` 单车道 | 2.10 | |
| `living_street` | 2.60 | |
| `service`（非停车场/巷道） | 2.80 | **辅路典型落点** |
| `service=parking_aisle/driveway/alley` | 3.60 | |
| `path` 且 bicycle=yes/designated | 1.50 | |
| `path` 其他 | 4.20 | |
| `track` 铺装 | 1.70 | |
| `track` 非铺装 | 3.50 | |
| 硬排除（motorway / private / bicycle=no / 未建成） | 10000 | |

**这张表就是"主路优先、辅路不作为重点"的完整实现。** 主路 1.00 与辅路 2.80 之间有 2.8 倍差距，意味着只有当辅路能省下 64% 以上的里程时才会被选中——实践中几乎不会发生，除非主路断路。

### 5.3 F_pass：可通行性乘子

硬约束（`F_pass = 10000`）：见 §6.1。软指标：

| 条件 | F_pass | 依据 |
| --- | --- | --- |
| surface 铺装 | 1.00 | |
| surface 未知 | 1.10 | 略保守但不过度惩罚 |
| surface 压实/碎石 | 1.25 | |
| surface 未铺装/土/沙 | 1.60 | |
| smoothness bad / very_bad | 1.30 | |
| width < 1.5 m | 1.20 | |
| grade 8–12% | 1.15 | |
| grade 12–16% | 1.40 | |
| grade > 16% | 1.90 | |
| lit=no 且夜间模式 | 1.15 | 白天模式为 1.00 |
| 群体佐证：contributor_count ≥ 3 | 1.00 | 有人骑过，确认可通行 |
| 群体佐证：contributor_count = 0 且 class 低 | 1.15 | **未知，略保守**（不是不可通行） |
| 存在 warn 级规则（dismount 等） | 1.50 | |

### 5.4 F_safe：安全乘子与安全否决

```
F_safe(e) = 1 + (1 - S(e)) × k_safe
```

`S(e) ∈ [0,1]` 为安全分（见 §7），`k_safe` 由模式决定。

**安全否决机制**（这是主路优先能否兼顾安全的关键）：

| 条件 | 处理 |
| --- | --- |
| `S(e) < 0.25` 且存在替代通路 | **排除该边** |
| `S(e) < 0.25` 且为唯一通路 | 保留，标记"高风险段"，规划完成后要求用户确认 |
| `S(e) < 0.40` | 保留但在结果中高亮，计入 `plan.high_risk_edge_count` |
| 用户已 `accept_risk` 覆盖 | 无条件保留 |

**为什么需要否决机制**：主路优先天然会导向车流大、限速高的道路。如果只有乘子而没有否决，一条 `S=0.15` 的高危路段只要够短就会被选中。否决机制保证"安全底线不可被里程效率兑换"。

### 5.5 F_crowd：群体热度乘子

```
heat_norm(e) = min(1, log(1 + contributor_count) / log(1 + N_ref))     N_ref = 50
F_crowd(e) = 1 / (1 + α × heat_norm(e) × confidence(e))
```

热度是"合理性与可通行性"的证据（别人都在骑，说明这条路适合骑），**不是安全证据**——安全由 `F_safe` 独立负责。这个区分避免"热门 = 安全"的错误推断。

`α` 取值：效率模式 0.3 / 平衡模式 0.5 / 安全模式 0.6。

### 5.6 F_personal：个人偏好乘子

```
p(e) = clamp(pref_score(e), -1, 1)
F_personal(e) = 1 - β × p(e) × min(1, ride_count(e) / 3)
```

- `pref_score` 来源：骑过且未标记问题 → 正（奖励，走熟悉路）；骑过但被用户标记差 → 负（惩罚）；未骑过 → 0。
- `ride_count / 3` 的饱和：骑 1 次不足以形成偏好，3 次以上视为稳定偏好。
- `β` 默认 0.25；**探索模式**下 `β = 0`（故意不走老路，用于发现新路线）。

### 5.7 转向代价（主路优先的关键配套）

主路优先若不配转向代价，会产生"在主路上频繁横穿马路"的锯齿路线。沿用现有 profile 的数值：

| 转向类型 | turn_cost |
| --- | --- |
| 主路直行 | 0 |
| 环岛 | 10 |
| 主路（arterial）转向 | 65 |
| 其他道路转向 | 95 |
| 信号灯路口 | 110 |
| 从主路进入低等级路 | 120 |
| 掉头 | 300 |
| 门 / 栏杆 / 隔离柱 | 650 |
| 阻断节点（private/no access） | 1000000 |

### 5.8 三档模式预设

| 参数 | 效率优先 | 平衡（默认） | 安全优先 |
| --- | --- | --- | --- |
| `k_safe` | 0.3 | 0.8 | 1.8 |
| `α`（热度） | 0.3 | 0.5 | 0.6 |
| `β`（个人偏好） | 0.15 | 0.25 | 0.25 |
| 安全否决阈值 | 不启用 | 0.25 | 0.40 |
| `F_class` 调整 | 主路再降 5% | 基线 | 支路降权减半（1.42→1.25） |
| 允许非铺装 | 是 | 是 | 否（F_pass 硬排除） |

---

## 6. 可通行性判定

### 6.1 硬约束（不可通行，`F_pass = 10000`）

| 条件 | 数据来源 | 备注 |
| --- | --- | --- |
| `bicycle=no` / `bicycle=private` | OSM | |
| `access=private` / `no` | OSM | |
| `highway=motorway` / `motorway_link` / `motorroad=yes` | OSM | |
| `highway=steps` | OSM | 台阶 |
| `highway=proposed` / `construction` / `abandoned` | OSM | 未建成 |
| 逆行单行且 `oneway:bicycle` 不为 `no` | OSM | 环岛、匝道直接排除 |
| `ford=yes`（涉水） | OSM | 水深未知一律排除 |
| `passability_rule.effect=block` 且在有效期内 | 规则表 | 施工封闭等 |
| 阻断节点（gate/private） | node 表 | |
| 用户 `edge_override.force_exclude` | 覆盖表 | |

### 6.2 软指标（可通行但降权）

见 §5.3 的 `F_pass` 表。核心原则：**未知时略保守（1.10–1.15），绝不直接排除**。排除只用于有明确证据的硬约束。

### 6.3 群体信号作为可通行性证据

| 情况 | 判定 |
| --- | --- |
| `contributor_count ≥ 3` | 强证据可通行，`F_pass` 不额外惩罚；即使 OSM 标注为 `path` 也放宽 |
| `contributor_count = 1–2` | 弱证据，`F_pass` 正常计算 |
| `contributor_count = 0` 且 `confidence > 0`（该区域有覆盖） | **未知**，保守 +0.15 |
| `contributor_count = 0` 且 `confidence = 0`（该区域无覆盖） | 完全未知，跳过该项 |

**关键区分**：`contributor_count = 0` 在"有覆盖的区域"和"无覆盖的区域"含义完全不同。前者是"真的没人骑"，后者是"没有数据"。这正是 `confidence` 字段存在的意义。

### 6.4 坡度与高程

高程数据源建议 Copernicus DEM GLO-30（开放、30m 分辨率）或 SRTM。派生：
- `grade_pct_mean`：按 edge 长度加权平均
- `grade_pct_max`：edge 内 50m 滑窗最大坡度
- `ascent_m` / `descent_m`：用于路线汇总

坡度代价参考现有 profile：`uphillcost = 65`、`downhillcost = 30`、`cutoff = 1.5%`。

---

## 7. 安全性判定

### 7.1 前提：国内无实测事故数据

安全分 `S(e)` 主要由**代理指标**构成。这不是缺陷，而是数据现实。必须做到两点：
1. `safety_edge_stat.components_json` 记录每个分项的来源与是否缺失，供解释层如实展示；
2. UI 文案明确"安全评估基于道路属性推断，非实测事故数据"。

### 7.2 安全分构成

```
S(e) = Σ (w_i × s_i × c_i) / Σ (w_i × c_i)
```

| 分项 | 权重 | 取值规则 |
| --- | --- | --- |
| 自行车设施 `s_fac` | 0.25 | separate 1.0 / track 0.85 / lane 0.70 / share_busway 0.50 / 无 0.30 / 未知 — |
| 限速 `s_speed` | 0.20 | ≤30 → 1.0；40 → 0.80；50 → 0.65；60 → 0.50；70 → 0.35；≥80 → 0.20；未知 → 0.50 |
| 车道数 `s_lanes` | 0.15 | 1 → 0.90；2 → 0.70；3 → 0.50；≥4 → 0.35；未知 — |
| 群体暴露 `s_crowd` | 0.15 | `heat_norm`（safety in numbers） |
| 事故 `s_acc` | 0.15 | 有数据时 `1 - min(1, 加权事故数/阈值)`；国内通常 `c=0` |
| 路口复杂度 `s_junc` | 0.05 | `1 - junction_risk` |
| 桥隧 `s_bt` | 0.03 | bridge/tunnel → 0.80；否则 1.0 |
| 照明 `s_lit` | 0.02 | yes 1.0 / no 0.70 / 未知 0.85 |

`c_i = 0` 的分项自动重分配权重（§4.4 规则 3）。

### 7.3 限速未知时的推断

`maxspeed` 在国内 OSM 覆盖很差。推断链：
1. 有 `maxspeed` 标签 → 直接用，`speed_source = tagged`，`c = 0.9`
2. 无标签但 `road_class = arterial` 且 `lanes ≥ 4` → 推断 60–80，`speed_source = inferred_by_class`，`c = 0.5`
3. 无标签且 `road_class = residential` → 推断 30，`c = 0.5`
4. 其他 → 未知，`c = 0`，该项跳过

**推断值必须标记 `speed_source`**，不得写入 `maxspeed` 字段本身，否则后续无法区分实测与推断。

### 7.4 路口复杂度 `junction_risk`

```
junction_risk = min(1, 0.25 × (degree - 2) + 0.3 × [与 arterial 相交] + 0.2 × [信号灯] + 0.15 × [环岛])
```
- `degree ≤ 2`（非路口）→ 0
- 高速路相交、复杂立交 → 接近 1

### 7.5 个人数据在安全判定中的角色

个人骑过没出事 **不等于** 安全（样本量小、幸存者偏差）。因此：
- 个人足迹**不进入** `S(e)` 的计算；
- 个人数据只影响 `F_personal`（偏好）；
- 例外：用户显式标记"这段我不喜欢/危险" → 写入 `safety_signal(kind='user_report')`，`confidence = 0.9`，直接参与安全分。这是用户的主动判断，可信度高于推断。

---

## 8. 异常与缺失数据处理

### 8.1 轨迹异常

| 异常 | 检测 | 处理 |
| --- | --- | --- |
| 停表（timer_pause） | FIT 事件 / 时间间隔异常 | 断开为独立子轨迹，**不跨缺口匹配**（避免补出虚假路段） |
| 静止漂移（stationary_drift） | 速度近零但坐标抖动 | 剔除该段，不计入统计（当前代码未产出此类型，需补） |
| 隧道丢星（tunnel_candidate） | 距离 >150m 且时间 >10s | 标记 `is_bridge=1`，置信度降为 0.5，不计入个人偏好学习 |
| 室内/虚拟训练 | 速度与距离不合理 | 整条排除 |
| 机场跑道/滑行道 | 需额外规则 | 整条排除（当前代码未产出此类型，需补） |
| 短城市活动 | 距离阈值 | 标记但保留，由用户决定 |
| 重复导出（同活动多格式） | `file_sha256` + 时间/距离相似度 | 幂等去重，只算一次 |
| 多设备同一活动 | 时间重叠 + 起终点接近 | 标记 `duplicate_group`，统计时只取一条 |

### 8.2 匹配异常

| 异常 | 处理 |
| --- | --- |
| 平行路多解（主路 vs 辅路） | HMM 转移概率裁决；置信度 <0.5 时**两条都不计入**统计，宁可丢失也不污染 |
| 匹配失败（离路 >100m） | 该段标记 `match_status=failed`，不写入 `personal_ride_match` |
| 跨层（桥上/桥下） | 用 `layer` + `is_bridge`/`is_tunnel` 区分；无法区分时置信度降为 0.4 |
| 长缺口（>500m 无轨迹） | 不自动补线；如需连通，仅作 `is_bridge=1` 标记且不计入任何统计 |
| 轨迹在路网外（新建路 OSM 未收录） | 记录为 `unmatched_segment`，可提示用户"此路 OSM 未收录"，不猜测 |

### 8.3 数据缺失

| 缺失 | 处理 | 禁止的做法 |
| --- | --- | --- |
| OSM 标签缺失（surface/maxspeed/lanes） | `confidence=0`，该项跳过；`F_pass` 取 1.10 | 填默认值当作事实 |
| 群体数据无覆盖 | `crowd_edge_stat.confidence=0`，`F_crowd = 1` | 当作"没人骑"惩罚 |
| 事故数据（国内常态） | `s_acc` 的 `c=0`，权重重分配 | 用 0 分拉低安全分 |
| 高程数据缺失 | 坡度项跳过，`grade_pct_* = NULL` | 当作平路 |
| 区域无任何数据 | 整条路线标记 `crowd_coverage_pct = 0`，UI 强提示 | 静默按主路优先出结果 |

### 8.4 数据冲突

| 冲突 | 处理 |
| --- | --- |
| 个人常走 vs 群体热度为零 | 个人优先；`F_crowd` 因 `confidence=0` 跳过（不惩罚） |
| 个人常走 vs 群体高风险 | 不否决；标记 `divergence`，结果中提示，由用户决定 |
| 热度高 vs 事故多 | 两个维度独立生效，不抵消；由安全否决机制兜底 |
| OSM 标注 vs 实际（如标注可骑实际封闭） | 以 `passability_rule`（用户/临时规则）优先；规则带有效期 |
| 同一 way 多版本属性不一致 | 以最新 `osm_timestamp` 为准，旧值不保留 |

### 8.5 数据陈旧

| 情况 | 处理 |
| --- | --- |
| OSM 快照过期（道路改线） | 每月更新；更新后用几何锚点重映射个人足迹（§4.2） |
| 临时施工封闭 | `passability_rule` 带 `valid_from`/`valid_until`，到期自动失效 |
| 个人足迹久远 | 按半衰期衰减（§4.4 规则 6），365 天半衰 |
| 群体热度久远 | 180 天半衰；`last_seen_date` 超过 2 年则 `confidence` 降为 0.3 |

---

## 9. 模块划分

| 模块 | 职责 | 复用/新建 | 关键接口 |
| --- | --- | --- | --- |
| **M1 osm-extract** | PBF → node/edge 表，属性归一化，高程派生 | 新建 | `buildGraph(regionId, pbfPath): GraphStats` |
| **M2 track-ingest** | 解析 FIT/GPX/TCX/ZIP，去重，异常分析 | **复用** `track-importer.ts` + `geo.ts` | `parseTracks(paths): ParsedTrack[]` |
| **M3 matcher** | HMM 地图匹配，输出边序列 + 置信度 | 新建 | `match(track, graph): MatchResult` |
| **M4 crowd-agg** | 群体数据聚合，去重贡献者，置信度计算 | 新建 | `aggregateCrowd(sources): void` |
| **M5 scorer** | 计算 `passability_edge_stat` / `safety_edge_stat` / `edge_score` | 新建 | `rescore(mode, params): void` |
| **M6 router** | A* / Dijkstra + 转向代价 + 安全否决；多候选生成 | 新建（BRouter 保留为对照与兜底） | `route(od, mode, opts): Plan` |
| **M7 explain** | 生成 `plan_explain`，风险段标注，缺失说明 | 新建 | `explain(plan): Explanation` |
| **M8 preference** | 从个人足迹与反馈学习 `pref_param` | 新建 | `learn(): ParamDiff` |
| **M9 plan-store** | plan/plan_leg 持久化，导出 FIT/GPX | **复用** `route-exporter.ts` | `savePlan` / `exportPlan` |
| **M10 storage** | SQLite schema、迁移、`snapshot_id` 管理 | **扩展** `geopackage.ts` | `migrate()` |
| **M11 override** | `edge_override` / `passability_rule` 管理 | 新建 | `setOverride` / `addRule` |
| **M12 regression** | 固定回归样例（OD 对 + 期望特征） | 新建 | `runRegression()` |

### 9.1 关于 M6：为什么建议自研路由层

现有 BRouter 路径有一个**根本限制**：`.brf` profile 只能读 OSM 标签和高程，**无法读取群体热度、事故信号、个人偏好**。这意味着 `F_crowd`、`F_safe`（事故分项）、`F_personal` 三项在 BRouter 内无法表达。

两个方案：

| 方案 | 做法 | 评价 |
| --- | --- | --- |
| **A. 两阶段** | BRouter 生成 K 条候选（多 profile × `alternativeidx`）→ 自研打分重排 | 快速可用，但候选集受 BRouter 代价函数限制，可能漏掉"主路为主 + 局部安全绕行"的最优解 |
| **B. 自研图路由** | 直接在自建 edge 图上跑 A*，代价函数完全可控 | 区域级路网（一个市/省）规模下完全可行，无需 CH 加速；能精确实现安全否决与个人偏好 |

**建议：先 A 后 B。** A 作为 M6 的第一版（2–3 天可见效，同时验证评分层），B 作为正式实现。理由是 B 的代价函数可解释性远优于 A——`plan_explain` 能逐边给出"为什么选这条路"，而 A 只能解释"为什么在候选里排第一"。

### 9.2 关于 M8：偏好学习要保守

第一版**不做机器学习**，只做规则：
- 统计个人足迹中各 `road_class` 的里程占比，与群体基线对比，得出"你比平均更偏好/回避某类路"的系数；
- 系数变化幅度限制在 ±30% 以内；
- 任何自动调整必须写入 `pref_param.source='learned'`，用户可一键重置。

理由：个人足迹样本量小、存在幸存者偏差（没骑过的路不代表不喜欢），过度拟合会让规划越来越窄。探索模式（`β=0`）是对抗这个问题的开关。

---

## 10. 关键流程

### 10.1 路网初始化 / 更新

```
1. 下载区域 extract（GeoFabrik），记录 snapshot_id
2. M1 构建 node/edge（含 road_class 归一化、高程派生）
3. 导出现有 personal_ride_match 的几何锚点
4. M3 用锚点重映射到新 edge_id（失败段标记 unmatched，不丢弃原始锚点）
5. M4 重新聚合 crowd_edge_stat（如有群体数据）
6. M5 全量重算 passability / safety / edge_score
7. M12 跑回归：固定 OD 对的 road_class 构成变化不超过阈值
8. 记录 snapshot 变更日志（新增/删除/属性变化的 edge 数量）
```

### 10.2 导入个人轨迹

```
1. M2 解析 → ParsedTrack[]，按 sha256 去重
2. 异常分析：停表分段、隧道标记、室内/虚拟排除
3. M3 HMM 匹配 → 边序列 + 每段置信度
4. 过滤：conf < 0.5 的段不写入统计
5. 写入 personal_ride / personal_ride_match
6. 增量更新 personal_edge_stat（幂等：重复导入不重复计数）
7. 标记受影响 edge 的 edge_score 为 stale
8. 可选：触发 M5 局部重算
```

### 10.3 规划一次路线（核心流程）

```
1. 输入：起终点 + 途经点 + 模式（效率/平衡/安全）+ 开关（探索/夜间）
2. 加载参数：pref_param + 模式预设 → params_hash
3. 读取 edge_score（缓存命中则直接用；params_hash 不匹配则重算）
4. 构建搜索图：
   a. 应用硬约束（F_pass = 10000 的边直接不入图）
   b. 应用 edge_override.force_exclude
   c. 应用安全否决（S < 阈值 且 非唯一通路 → 排除）
5. M6 搜索：
   a. A*（启发函数 = 直线距离 × min_total_factor）
   b. 转向代价在节点扩展时计算（需要边-边转移表）
   c. 记录每个入选边的 cost 分解
6. 若无可行解：
   a. 放宽安全否决阈值重试（记录已放宽）
   b. 仍无解 → 明确报错"起点或终点不可达"，不返回直线
7. M7 生成解释：逐段标注主导因子（class/pass/safety/crowd/personal）
8. 汇总：里程、爬升、预计时长、高风险段数、群体数据覆盖率
9. 写入 plan / plan_leg / plan_explain（含 params_json 保证可复现）
10. 呈现：路线 + 风险段高亮 + "数据不足"提示（若 crowd_coverage_pct 低）
```

**第 6 步尤其重要**：现有实现会静默退回直线草线（`source: 'direct'`）。在主路优先场景下这更危险——用户会以为拿到了一条真实路线。**必须改为显式失败**，或至少在结果中用虚线 + 强提示区分。

### 10.4 反馈与学习

```
1. 用户对某段操作：接受 / 拒绝 / 标记危险 / 标记喜欢
2. 写入 plan_feedback；标记危险 → 写 safety_signal(kind='user_report')
3. 拒绝某段 → 临时加入 edge_override.force_exclude（带有效期，避免永久污染）
4. M8 定期（每次规划后异步）重算偏好系数：
   a. 统计个人 road_class 里程占比 vs 群体基线
   b. 计算调整量，限制在 ±30%
   c. 写入 pref_param(source='learned')
5. params_hash 变化 → edge_score 失效 → 下次规划重算
6. 用户可随时"重置为默认"或"锁定当前参数"
```

---

## 11. 实施顺序与验收

| 阶段 | 内容 | 依赖 | 验收口径 |
| --- | --- | --- | --- |
| **P0** | M1 路网构建（单城市）+ M10 存储 + 主路优先 `F_class` | 无 | 区域内 OSM 道路全覆盖；`road_class` 归一化正确率抽检 >95% |
| **P0** | M6 基础 A*（仅 `F_class` + 硬约束） | M1 | 固定 20 组 OD 对，主路里程占比 >70%（对比 BRouter 主路 profile 结果一致） |
| **P1** | M2 + M3 个人轨迹导入与匹配 | M1 | 导入 20 条真实轨迹，匹配成功率 >90%；平行路场景（主路/辅路）误判率 <10% |
| **P1** | M5 可通行性 + 安全代理指标 | M1 | `safety_edge_stat` 覆盖 100% edge；`components_json` 可完整解释 |
| **P1** | M7 解释层 + 缺失提示 | M5 | 任一规划结果可逐段给出代价分解；数据不足时有明确提示 |
| **P2** | M5 `F_crowd` + `F_personal` + 三档模式 | M3、M4 | 三档模式在同一 OD 对上给出明显不同的路线 |
| **P2** | M11 override + 反馈闭环 | M5 | 用户拒绝某段后，下次规划不再包含 |
| **P3** | M4 群体数据（若能获取）+ 置信度体系完整化 | M1 | `crowd_edge_stat` 覆盖率与置信度分布可报告 |
| **P3** | M8 偏好学习（保守规则版） | M3 | 学习系数变化幅度受控；可一键重置 |
| **P3** | M12 回归套件 | 全部 | 路网更新后回归通过；固定样例结果稳定 |

**建议先做 P0 的第一项和第二项**：这两项做完就能验证"主路优先"是否真的成立（对比 BRouter 结果），成本最低、信息量最大。

---

## 12. 需要你确认的问题

| # | 问题 | 影响 | 我的建议 |
| --- | --- | --- | --- |
| Q1 | 规划区域范围是多大？（单城市 / 单省 / 全国） | 决定自研图路由是否可行、内存与磁盘预算 | 先单城市或单省，验证后再扩 |
| Q2 | 是否有高程数据源？ | 坡度代价与安全评估都需要 | Copernicus DEM GLO-30（开放） |
| Q3 | 是否能获取 OSM 公开轨迹点？ | 决定群体热度是否成立 | 先按"拿不到"设计，用 OSM 标签推断兜底 |
| Q4 | 是否愿意贡献自己的轨迹到 OSM？ | 长期看能提升区域数据质量，但会公开个人轨迹 | 不建议，隐私优先 |
| Q5 | 足迹核验功能是否继续保留？ | 决定是否需要隔离"规划侧自动匹配"与"核验侧人工审核"两套语义 | 保留，但代码与存储严格隔离 |
| Q6 | 安全否决的默认阈值？ | 直接影响路线是否绕远 | 平衡模式 0.25；可先跑一批 OD 对看影响 |
| Q7 | 是否需要保留 BRouter 作为对照？ | 便于验证自研路由的正确性 | 保留，作为回归基准 |

---

## 附录：与现有代码的衔接点

| 现有文件 | 复用方式 |
| --- | --- |
| `src/main/io/track-importer.ts` | 直接复用（解析、ZIP 流式、异常分析） |
| `src/shared/geo.ts` | 复用测距、几何哈希；`analyzeTrackAnomalies` 需补 `stationary_drift` / `airport_runway` / `short_urban` 三类（当前从不产出） |
| `src/main/io/route-exporter.ts` | 复用 FIT/GPX/GeoJSON 导出；建议把 5.5 m/s 固定速度改为按 `plan.est_duration_s` 生成时间戳 |
| `src/main/db/geopackage.ts` | 复用 SQLite 封装；新增 §3 的表；必须补 schema 版本机制（当前只有 `CREATE TABLE IF NOT EXISTS`） |
| `resources/profiles/cycling-main-road.brf` | 作为 `F_class` 与转向代价的数值来源 |
| `src/main/routing/brouter-service.ts` | 保留为对照基准与兜底；**主路优先需把默认模式改为 `cycle-main`** |
| `src/main/routing/overpass-service.ts` | 复用 bbox 查询能力，用于小范围标签补全 |
