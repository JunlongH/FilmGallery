# FilmGallery 移动端联网说明

本项目的移动 App 通过 HTTP/JSON 访问本机 FilmGallery 服务器，请按下面步骤确认网络配置。

## 1. 服务器端

- 在 PC 上启动 FilmGallery 服务（`server/server.js`）。
- 确认监听地址是 `0.0.0.0`，端口默认为 `4000`。
- TLS 启用时主服务是 `https://0.0.0.0:4000`，回环 HTTP 镜像是
  `http://127.0.0.1:4001`；以启动日志中的 `SERVER_PORT` 和
  `SERVER_HTTP_PORT` 为准。
- 在 PC 浏览器访问：
  - `http://127.0.0.1:4001/api/auth/status`
  - 能返回 JSON 即表示后端正常。

## 2. 获取 PC 的可访问 IP

- Windows 终端执行：

```powershell
ipconfig
```

- 找到当前联网网卡的 IPv4 地址，例如：
  - 家用路由：`192.168.x.x`
  - 手机热点：`192.168.43.x` 等。

## 3. 手机与 PC 在同一网络

满足以下任一条件：

- 两者都连在同一个 Wi‑Fi；或
- 手机开热点，PC 连接手机号热点。

确认：

- 在**手机浏览器**访问：

  ```text
  https://<PC-IP>:4000/api/auth/status
  ```

  如果能看到 JSON，说明手机 → 服务器 的网络是通的。

## 4. 在 App 中设置 Server URL

- 打开 App → `Settings`：
  - 在 `Server URL` 中填入：

    ```text
    https://<PC-IP>:4000
    ```

  - 例如：`https://192.168.1.5:4000`（直连局域网时仍需信任现有本地 CA）。
- 点击 **Test Connection**：
  - 成功提示：说明配置正确；
  - 失败时，请先对照上面的“手机浏览器测试”排查。

> 注意：如果只输入 IP 或域名，App 会自动补上 `http://` 前缀，但推荐直接写完整地址。

## 5. 安卓系统设置建议

为避免系统/ROM 阻止独立 APK 联网，建议检查：

- 关闭或暂时断开 VPN（状态栏无 `VPN` 图标）。
- 关闭极端省电 / 数据节省模式：
  - 电池/电量设置中，不限制 FilmGallery 后台活动。
  - 数据节省中允许 FilmGallery 使用数据和 WLAN。
- 安全中心 / 手机管家：
  - 在“应用联网权限/防火墙/流量管理”中，允许 FilmGallery 使用移动数据和 WLAN。

## 6. 常见错误说明

### ERR_NETWORK / Status: N/A

- 说明请求在到达服务器前就被系统或网络栈拦截，常见原因：
  - VPN / 防火墙规则拦截了此 App 的流量。
  - ROM 对第三方 APK 的 HTTP 直连有额外限制。
- 建议：
  1. 先确认手机浏览器能访问 `https://<PC-IP>:4000/api/auth/status`；
  2. 确认已按第 5 节中的系统设置放宽限制；
  3. 必要时，在另一台 Android 设备上安装同一 APK 做对比测试。

## 7. 公网访问

Cloudflare Tunnel 或其他反向代理应将公网 HTTPS 转发到本机的
`http://127.0.0.1:4001`。手机填写 `https://filmgallery.cloud`，无需安装
FilmGallery Local CA；账户登录后，Bearer 会话也会用于图片请求。不要把令牌
放进图片 URL 查询参数。当前仓库的桌面、手机和手表登录界面已改为账户密码，
但必须先在本机设置账户后再开放公网访问。

### 7.1 账户与浏览器来源

首次启动前可在本机进程环境中临时设置 `FG_ADMIN_USERNAME` 和
`FG_ADMIN_PASSWORD`，服务器只会把 scrypt 哈希写入 `auth-account.json`，不会
记录密码。受管 Electron 可在首次运行时通过应用内界面初始化；独立服务和 NAS 请使用 `server/scripts/setup-account.js`，通过标准输入提供 JSON 账户信息。该命令拒绝覆盖已有账户。不要把密码写进仓库、Cloudflare 配置或聊天记录。

服务器默认只允许 Electron `file://`、本机回环和 Capacitor 来源。若另外部署了
浏览器前端，使用逗号分隔的 `FG_ALLOWED_ORIGINS` 显式列出来源，例如：

```powershell
$env:FG_ALLOWED_ORIGINS = 'https://filmgallery.cloud'
```

公网 Cloudflare Tunnel 只转发到 `http://127.0.0.1:4001`；Cloudflare 负责公有
HTTPS，客户端不再需要 FilmGallery Local CA。图片和 API 均使用登录后的会话，
不要把令牌放入 URL 查询参数。
