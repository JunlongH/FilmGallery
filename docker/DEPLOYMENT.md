# 在极空间 Z4Pro 部署 FilmGallery

## 准备共享文件夹

在 ZOS 的个人或共享文件管理中创建一个由你管理的本地相册文件夹，例如命名为 `FilmGallery-Library`。另建一个用于放置 Compose 和脚本的部署目录。还原演练使用第三个独立相册目录。数据库需要 NAS 本地文件系统，避免用经 SMB/NFS 从其他设备挂入的目录或正在做文件级同步的目录打开 SQLite。

在 ZOS 的目录选择器确认相册目录的实际宿主绝对路径，并给容器 UID/GID 1001 对该目录及现有内容的读写权限。在图形界面分别核对项目目录与相册目录的完整路径；若相册位于部署包内、项目目录内或经符号链接指向这些目录，重新选择用户共享文件夹。命令行部署脚本也会检查路径。相册布局如下。

```text
FilmGallery-Library/
  film.db
  uploads/
    rolls/
    digital/
  auth-account.json
  luts/
```

数据库、账户、LUT 和照片均在这个共享目录下。SQLite 运行时还可能生成 WAL 和 SHM。容器内的临时上传在 `/tmp/FilmGallery`，请给 Docker 所在磁盘留出上传和处理空间。旧主 Compose 的 `STORAGE_PATH` 表示父目录，迁移时把实际包含 `film.db` 和 `uploads` 的原 `STORAGE_PATH/FilmGallery` 填入新变量。旧部署取出自定义 LUT 放到 `luts/`，账户按原实际位置复制。保留原离线副本。

## 在 Windows 打包

安装可用的 Linux Docker 引擎和 buildx，在 `implementation` 根目录执行以下 PowerShell 命令。构建使用 Node 22、Linux 原生 SQLite、Sharp 和 LibRaw；完成后会校验原生库可加载。

```powershell
.\docker\build-image.ps1 -Version z4pro-local
.\docker\create-release-package.ps1 -Version z4pro-local
```

把生成的 zip 复制到 NAS 的部署目录并解压。版本迭代时采用新标签并保存上一版部署包。脚本遇到同名输出将停止，构建默认仅生成本地镜像。

## 在 ZOS 配置与启动

1. 在 Docker 的镜像导入功能选择包内 `filmgallery-image.tar`，核对标签 `filmgallery/server:z4pro-local` 和架构 `linux/amd64`。
2. 复制 `.env.example` 为 `.env`，将 `FILMGALLERY_LIBRARY_PATH` 填为上面已创建的相册目录的绝对路径。若 ZOS 的 Compose 界面不读取同目录 `.env`，在项目变量中填同样的值，或把变量替换成实际值后预览配置。
3. 支持 Compose 的版本可在项目中加载 `docker-compose.yml`。仅支持手工创建容器的版本选同一镜像，把已有相册目录以读写 **bind mount** 映射到 `/srv/filmgallery`，采用镜像的默认环境、用户和启动命令，配置停止后按需重启。相册目录应独立于容器或项目的安装目录。挂载类型、宿主路径和目标路径都应在创建前核对。
4. 镜像提供内部 HTTP 4000。Compose 只向 NAS 回环发布端口。NAS 上反向代理可连接 `http://127.0.0.1:4000`，同 Docker 网络中的独立代理容器使用 `http://filmgallery:4000`。手工配置时用对应的回环绑定或仅连接同一 Docker 网络。手机、桌面使用具有受信证书的 HTTPS 入口。
5. 从 Windows 迁移时，在首次启动前将经过还原验证的 `auth-account.json` 放在相册根目录。空白演练库可从 ZOS 的**容器终端**打开 Bash，以下命令以交互输入创建账户（密码至少 12 个字符）。密码仅通过标准输入传给容器内账户初始化程序；若账户已存在，程序拒绝覆盖。

```bash
read -rsp 'New administrator password: ' password && echo
printf '%s' "$password" | node -e "const fs=require('node:fs');process.stdout.write(JSON.stringify({username:'admin',password:fs.readFileSync(0,'utf8')}))" | node /app/server/scripts/setup-account.js
unset password
```

有 NAS Shell 且支持 Docker Compose v2 时，可在解压后的部署目录运行：

```bash
docker load -i filmgallery-image.tar
docker compose config --quiet
bash deploy.sh start
bash test-deployment.sh
```

## 空库验证与卸载演练

有 Python 和本地 Docker 的测试电脑可在部署包目录运行 `python tests/test-library-persistence.py --image-version z4pro-local`。使用其他镜像标签时替换参数。脚本会创建独立的 Compose 项目和临时相册，检查镜像拒绝无挂载及竞争写入的实例，然后验证真实 API 与重装后的文件。

1. 使用测试账号通过客户端导入可识别的 JPEG，记录照片数量、文件名，打开缩略图和原图。NAS 模式下，提交一张 RAW 应得到格式提示。需要 LUT 时也导入一份测试 LUT。
2. 在 ZOS 文件管理器确认相册共享文件夹可见照片和库文件。命令行测试脚本会显示实际挂载映射，检查健康、发现接口与匿名访问。选择一张原图记录 SHA-256。
3. 等客户端上传及后台任务结束，停止容器。移除该测试项目或容器；命令行为 `bash deploy.sh uninstall`。图形界面仅选择容器或项目资源，保留宿主共享文件夹。如系统提示一并删除本地数据目录，取消该选项。到文件管理器重新确认 `film.db`、账户、LUT 和样片仍存在。
4. 用同一镜像和同一宿主目录新建容器，重新登录，确认同一张照片、原图校验值、相册数量和 LUT，随后再次上传样片。测试人员应分清“移除应用后数据保留”与“从独立备份恢复”两项验收。

## 正式备份、切换与回滚

预先用独立副本演练。正式切换前暂停写入，确认所有导入、后台任务及 SQLite 写者已退出并完成 checkpoint。保留一份完整离线源副本与文件哈希清单，在首次启动目标前验证复制结果、SQLite 完整性及数据库引用文件在 Linux 大小写规则下可读。相册数据、账户、LUT 和所需隐藏文件均要纳入副本。NAS 启动时如有数据库迁移，会在同一共享目录创建 `film.db.pre-migration`。迁移失败重启时会保留这份起始快照，整轮成功后才改名归档，历史自动快照保留最近三份。

NAS 已运行项目的离线备份可在 NAS 上使用以下命令。第二个参数为已有、位于相册树外的独立备份目录，替换成实际路径。命令将归档整个挂载目录、读回检查归档结构，并在旁边生成同名的 `.tar.sha256` 文件。请将两者一并保存在独立备份位置。

```bash
bash deploy.sh stop
bash deploy.sh backup "/实际的独立备份目录"
bash deploy.sh start
```

还原演练使用 Python 3.9 或更新版本，在有写权限的测试共享目录内选择一个尚不存在的子目录。用将来运行服务的账号执行还原（镜像默认 UID/GID 为 1001:1001），确保该账号能读写还原出的图库和账户文件。

```bash
python3 restore-library.py "/实际的独立备份目录/实际备份文件.tar" "/实际的测试共享目录/还原图库"
```

工具会读取相邻的 SHA-256 清单，校验归档、SQLite 完整性和外键，成功后才发布目标目录。旧备份可以用 `--sha256` 传入单独保存的校验值。使用独立测试项目，只挂载还原目录，登录原测试账号，查看原图、正片、缩略图、LUT 及导出成品，并实际导入和导出一张新样片。

发布包也提供自动化演练。在 NAS 测试共享目录中预留空间，使用可以操作 Docker 的账号运行以下命令。`--work-parent` 指定已有测试父目录，脚本会在其中新建临时图库，使用独立 Compose 项目和本机随机端口。

```bash
python3 tests/test-backup-roundtrip.py --image-version z4pro-local --work-parent "/实际的测试共享目录"
```

临时 HTTPS 域名验收后再切换正式流量，始终只保留一套正式写入源。升级前制作离线副本，沿用原部署目录和 `.env`，导入新标签并仅更新 `IMAGE_VERSION`，然后运行 `bash deploy.sh update`。新版默认项目名固定为 `filmgallery`；原部署若指定了项目名，先停旧实例，在同一项目名下更新（使用原 ZOS 项目或原 `COMPOSE_PROJECT_NAME`）。新版容器启动时需要独立挂载点，并持有相册根目录 `.filmgallery.lock` 的排他锁，容器退出后系统释放锁。切换后已有写入时，先冻结并保留 NAS 的最新库与照片、核对增量，再处理回退。旧版本需要兼容的数据库快照；恢复至新的共享文件夹并核验后再接管流量。


### AI 密钥备份与旧客户端升级

NAS 使用数据库目录中的 `.ai-key` 加密持久化的 AI API 密钥。备份或迁移时，必须将该文件与数据库一起安全备份和恢复；不要重新生成或删除它，否则无法解密已保存的密钥。POSIX 系统上该文件仅允许所有者访问。也可通过 `AI_API_KEY` 环境变量提供全局密钥。启动时会迁移全局及所有模型的历史明文密钥；迁移失败保留原值并禁用 AI，普通相册仍可用。迁移前的数据库备份可能仍包含明文密钥，应限制访问并按既有保留政策保护或处置这些备份。

拍摄记录的完整替换现在需要客户端提供读取时的 `shot_logs_expected` 快照。旧版客户端保存时会收到 HTTP 409，以避免覆盖其他设备的新记录；请升级客户端并重新打开拍摄记录后再编辑。手表追加使用稳定条目 ID，允许对同一请求安全重试。

### 离线检查与缩略图修复

在停服并完成 SQLite checkpoint 的图库副本上演练。把 `LIBRARY` 指向该副本的绝对路径，把 `IMAGE` 设为已导入的 FilmGallery 镜像。检查报告写在图库外，记录的路径相对于 `uploads`，包含原文件名，应妥善保存。

```sh
LIBRARY='/实际的离线图库路径'
IMAGE='filmgallery/server:实际标签'
REPORT="$PWD/library-check.json"
python3 check-library.py "$LIBRARY" --offline > "$REPORT"
docker run --rm --network none --entrypoint node \
  -v "$LIBRARY:/srv/filmgallery:ro" -v "$REPORT:/report.json:ro" "$IMAGE" \
  scripts/repair-thumbnails.js /srv/filmgallery /report.json
```

检查命令返回 0 表示通过，1 表示发现问题，2 表示检查未能完成。需要逐个校验原图时，在检查命令末尾添加 `--hash-originals`，报告会记录 SHA-256，并比对库中已有的数码原图哈希。检查运行中的图库时省略 `--offline`，检查器会读取包括已提交 WAL 记录在内的数据库快照。若检查期间有导入或删除，请在暂停写入后复核文件问题。

预演会解码每项可用的缩略图来源。`ready` 表示可以生成，`refused` 附有无法处理的原因。核对报告及离线备份后，给图库挂载写权限并应用修复，然后复查。

```sh
docker run --rm --network none --entrypoint node \
  -v "$LIBRARY:/srv/filmgallery" -v "$REPORT:/report.json:ro" "$IMAGE" \
  scripts/repair-thumbnails.js /srv/filmgallery /report.json --apply
python3 check-library.py "$LIBRARY" --offline > "$PWD/library-check-after.json"
```

修复工具会持有图库的排他锁，并再次核对数据库里的照片、缩略图及来源。历史正片缩略图可从同帧的现存正片缩略图逐字节恢复。需要重新生成时，工具依据来源使用 Sharp 生成 JPEG。每项单独发布，重跑时已有文件显示 `already_present`。复查报告会继续列出需要人工处理的原图、数据关联及其他问题。
