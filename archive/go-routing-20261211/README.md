# RoadPlan Go 算路归档

2026 年 12 月 11 日的归档保留 Go 引擎源代码、桌面适配层、构建脚本、测试、预编译分块设计和第二步验收数据。当前 Windows 构建使用本地 BRouter 和随包 JRE。

- [Go 源代码](engine/)包含 OSM 导入、紧凑图、搜索、转向限制、几何匹配以及 Go 单元测试。
- [四叉树设计](docs/design/规则四叉树预编译路网-v2.md)链接到[体积、性能和策略实测](evidence/)。[小样本验证脚本](docs/design/verify-quadtree-v2.mjs)可以独立运行。
- [旧桌面适配层](src/main/routing/)、[构建脚本](scripts/build-routing-core.mjs)及[端到端测试](e2e/)按原目录结构保留。旧桌面测试需配合归档时的项目公共模块和窗口入口恢复运行。旧的 Geofabrik 下载与本机建图代码也随适配层归档。
