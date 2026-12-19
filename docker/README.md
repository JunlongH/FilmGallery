# FilmGallery 极空间 Z4Pro 部署

服务端镜像目标为 Linux AMD64。相册使用 NAS 上独立的用户共享文件夹，部署目录仅保存 Compose、配置和管理脚本。Android 和 Electron 使用反向代理提供的 HTTPS 入口。

1. 在 Windows 上运行 `docker/build-image.ps1`，再运行 `docker/create-release-package.ps1`。发布包内有镜像 `filmgallery-image.tar`。
2. 在 NAS 上导入镜像，复制 `.env.example` 为 `.env`，填写实际相册路径，按指南映射并启动容器。
3. 先使用测试共享文件夹和样片验证登录、导入、容器移除后重新安装与恢复。

在桌面客户端打开胶卷，进入「Batch → Batch Render」，选择「渲染后导出到 NAS」。默认导出目录是共享相册下的 `exports/`，在目录选择器中显示为 `/srv/filmgallery/exports`。桌面负责渲染，NAS 保存成品。已有同名文件会保留，新成品自动添加 ` (1)` 等后缀。

存储目录选择、ZOS 图形操作和升级回滚见 [部署与验收](DEPLOYMENT.md)。
