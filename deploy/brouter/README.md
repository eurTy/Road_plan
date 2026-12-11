# 在线 BRouter 部署

直接使用上游 BRouter 1.7.10 发布包及其路网标签字典，构建时校验 SHA-256。镜像复用 RoadPlan 的 `cycling-distance.brf`，`profile:roadplan_strategy=0/1/2` 分别对应最近距离、大路优先和最小爬坡。应用继续负责最终路线选择和通行审计。[BRouter HTTP 服务](https://github.com/abrensch/brouter#run-the-brouter-http-server) · [BRouter 1.7.10 发布包](https://github.com/abrensch/brouter/releases/tag/v1.7.10)

将 GitHub 仓库连接到 Render Blueprint 时选用 `deploy/brouter/render.yaml`。模板由 Render 提供 HTTPS 地址，运行时只开放算路和健康检查。健康检查实际查询福建路网。默认两块 RD5 覆盖福州至晋江及惠安至厦门的验收路线，扩大覆盖前通过 Docker 构建参数 `RD5_TILES` 加入所需的网格。路网在镜像里，客户端首次启动无需下载。[Render Docker 部署](https://render.com/docs/docker) · [上游 RD5 网格说明](https://github.com/abrensch/brouter#download-segments-files)

公网验收通过后再将托管地址写入桌面发布包的默认在线服务配置。已有高德 Web 服务 Key 的客户端可沿用直接 API 兜底。面向全新用户的免配置高德兜底需要独立运行的受限转发服务，Key 由服务端保管。
