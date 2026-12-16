<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/meridian-dark.png">
    <img src="docs/images/meridian-light.png" alt="Meridian · 子午线，穿过山谷的骑行路线" width="560">
  </picture>
</p>

# Meridian · 子午线

**在 Windows 上规划骑行路书，整理骑过的路。** 比较同一段路的距离和爬升，拖动路线绕开不想走的路，再把路书导出到码表。骑完后，导入历史轨迹，在自己的地图上查看去过哪里、经过多少次。

[下载 v1.2.0](https://github.com/eurTy/Meridian/releases/tag/v1.2.0) · [更新说明](release-notes.zh-CN.md) · [使用手册](docs/guide.zh-CN.md) · [开发与测试](docs/development.zh-CN.md)

## 下载 Windows x64

| 选择 | 适用场景 |
| --- | --- |
| [便携版 · Meridian-1.2.0-Portable.exe](https://github.com/eurTy/Meridian/releases/download/v1.2.0/Meridian-1.2.0-Portable.exe) | 下载后双击，无需安装。设置和草稿保存在当前 Windows 账户中。 |
| [安装版 · Meridian-Setup-1.2.0.exe](https://github.com/eurTy/Meridian/releases/download/v1.2.0/Meridian-Setup-1.2.0.exe) | 选择安装位置，使用桌面或开始菜单快捷方式启动。 |
| [源码 ZIP](https://github.com/eurTy/Meridian/releases/download/v1.2.0/Meridian-1.2.0-Source.zip) · [SHA-256](https://github.com/eurTy/Meridian/releases/download/v1.2.0/SHA256SUMS.txt) | 查看本版源码，或用 PowerShell 的 `Get-FileHash` 核对下载文件。 |

**从旧版升级**　先退出旧程序，再运行新版。原来的 RoadPlan Studio 已更名为 Meridian · 子午线。继续使用同一 Windows 账户即可沿用路书、规划草稿、高德设置和离线路网，不需要搬动数据目录。

## 规划第一条路线

1. **标点**　双击地图设起点，再单击添加途经点和终点。触屏也可以双点，缩放用双指。
2. **挑路**　选择全程策略，或展开一段单独调整。点地图上的备选线即可切换。跨河偏好和穿山偏好在「算路与缓存」中独立设置。
3. **改道**　拖动主线到目标道路，蓝线显示本机预览。停稳后会尝试精算，松手采用。要保留明确的往返点，请设为途经点。
4. **看坡**　单击海拔图定位，按住拖动可沿路线查看。灰色表示估算或缺测衔接。按地图右侧的 3D 键可从侧面看山路。
5. **带走路书**　添加补水点、住宿或垭口提示，导出 FIT、GPX 或 GeoJSON。推行与换乘接续不计骑行里程，GPX 分轨迹段，FIT 分文件。

| 策略 | 怎么选 |
| --- | --- |
| 大路优先 | 优先考虑连贯、平缓的可骑干道。缺高程的备选不会抵消已确认的爬升优势。 |
| 最小爬坡 | 在绕行预算内比较可信的累计爬升。爬升相同再比较里程。 |
| 最近距离 | 比较相同接道点、相同通行条件下可用候选的实际里程。 |

单次骑行算路上限为 250 公里。更长的路线可分段规划，再合并已经接通的同策略分段。地图数据可能缺少通行标志，请按现场情况骑行。

## 历史足迹与隐私

- 导入 FIT、GPX、TCX 或 ZIP，先核对草线，采纳后才计入个人足迹。分享前可以按隐私区裁切并导出脱敏副本。
- 路网优先从本机读取。已有或缓存的区域可以离线算路，底图和三维地形有各自的缓存。缺图时，智能模式可能向在线服务发送算路点位。可用 `--offline-routing` 限制算路联网。
- 历史轨迹的连续段涉及隐私区时，只用已有本机路网拟合。缺图或匹配偏差过大时保留原轨迹。公开版不内置个人高德 Key。
- 空白项目可按出口 IP 估计初始城市，使用 `--no-geoip` 可关闭。具体联网条件、项目恢复方式和导出范围见[使用手册](docs/guide.zh-CN.md)。

## 反馈与开发

遇到选线或地图问题，可[提交问题](https://github.com/eurTy/Meridian/issues/new/choose)。请注明版本、策略和复现步骤，用附近的公共地点代替家庭住址。分享前请遮住个人 Key、私有地址和真实行程。

本仓库维护 Windows 桌面版，使用 Electron、React、TypeScript、MapLibre GL 和 BRouter。构建需要 Windows x64、Node.js 和 JDK 17。详见[构建与回归步骤](docs/development.zh-CN.md)及[备用算路服务部署](deploy/brouter/README.md)。

路网数据来自 [OpenStreetMap 贡献者](https://www.openstreetmap.org/copyright)，算路使用 [BRouter](https://github.com/abrensch/brouter)。随包组件的来源和许可见安装目录中的 `resources/routing-core/THIRD-PARTY-NOTICES.txt`。

**Windows 首次运行**　当前程序未签名。如遇 SmartScreen 提示，请先核实下载来源和 SHA-256，确认无误后选择「更多信息 → 仍要运行」。
