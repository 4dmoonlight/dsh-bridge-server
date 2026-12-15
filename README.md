# dsh-bridge-server

本仓库包含 Hub、部署工具、macOS 和 iOS 客户端。[跨设备插件](https://github.com/4dmoonlight/dsh-bridge-plugin) 在独立仓库维护。跨仓库测试使用 `packages/dsh-cross-device` 子模块固定的插件版本。

给 DeepSeek Harness（DSH）做的**会话同步中转**：Mac 上读取本地会话，推给一台你自己控制的中转服务器；其他设备（或另一台 Mac）从中转读，或让它实时向 Mac 要最新版本。

原生客户端仍只同步会话，不同步终端、文件、模型配置或聊天。DSH 的「跨设备」插件另可列出已配对设备，在新标签页打开远端实际运行的 DSH Web。

```
Mac (dsh-bridge)  ──push──►  中转服务器 (hub)  ◄──list/read──  其他客户端
       ▲                          │
       └──── long-poll 取指令 ─────┘   在线时实时取最新会话，离线时读已存快照
```

## 为什么是这种形态

参考了两个成熟实现，但只取最小可用的一刀：

- [ds-harness-remote](https://github.com/liguobao/ds-harness-remote)：WebSocket 控制面 + 盲转发 + Noise 端到端加密，服务端**从不存会话内容**；功能全，但体量大。
- [dsh-mobile-plugin](https://github.com/WNLUO/dsh-mobile-plugin)：AI-HUB 手机协议、二维码配对和网络传输的上游实现。

本项目保留它们的核心形态（**宿主主动外拨、设备身份随请求携带、服务端单调 revision、live/stored 明确区分**），但换成零依赖 HTTP + long-poll，并把“会话快照”真正落盘，因此：

- Mac 不需要公网 IP、不需要开入站端口、不需要证书；
- 客户端在 Mac 睡眠时也能读到上一次的快照；
- 约 2.2k 行实现（服务端 900 行、Mac 端 1.3k 行），没有构建链（服务端零依赖，Mac 端一个 SwiftPM 包）。

离线会话同步使用单租户存储，服务端持有**明文会话副本**——见 [docs/SECURITY.md](docs/SECURITY.md)。

## 快速开始

要求：搭载 Apple 芯片的 Mac、macOS 13+、Node ≥ 22.5、Xcode 命令行工具、`zstd`（`brew install zstd`）。

```bash
git clone --recurse-submodules https://github.com/4dmoonlight/dsh-bridge-server.git
cd dsh-bridge-server
./install.sh all
```

安装脚本会：生成中转令牌 → 起中转（LaunchAgent，默认 8787）→ 编译并安装 `dsh-bridge` 到 `~/.local/bin` → 注册本机 → 起宿主循环（LaunchAgent）。

验证：

```bash
~/.local/bin/dsh-bridge doctor
~/.local/bin/dsh-bridge push --limit 50
~/.local/bin/dsh-bridge list
```

想看界面：`~/.local/bin/dsh-bridge ui`。

开启会话同步后，插件合并本地文件变更通知，并定期核对目录。普通 Mac 推送会先向 Hub 核对该设备的同步记录；已确认且未变的文件可跳过读取和上传。显式 `--full` 仍读取完整清单。设备面板在后台暂停刷新，回到前台立即读取当前状态。

「跨设备」显示插件的运行版本和 GitHub 最新发布版本。从一台配对的 Mac 打开另一台 Mac 的 Web 时，这里显示被连接 Mac 的版本。目标机运行 0.4.3 或更新版本后，即可在远程窗口点击「在受控 Mac 上安装」。安装完成后，在目标机上重启 DSH 以加载新版。旧版可先在目标机本地升级一次。

## 在浏览器打开远端 DSH

如需配对手机，请单独安装 [AI-HUB 手机插件](https://github.com/WNLUO/dsh-mobile-plugin) 并在该插件内完成配对。

两台 Mac 安装本部署的插件，在「跨设备」登录同一 Google 账号后，点击在线设备的「打开 Web」。插件验证设备证书，支持局域网、IPv6、FRP XTCP、Tailcat、WebRTC、iroh 和可选系统 VPN，自动回退到 STCP 或加密 Hub。本机「连接设置 → 连接诊断（近 24 小时）」显示同账号的脱敏连接事件。设备列表会提示新加入的 Mac，点击「撤销设备」可断开它的连接。[部署与连接说明](docs/WEB-ACCESS.md)

已连接系统分流 VPN 时，可在「跨设备 → 连接设置 → 管理 VPN 配置」为目标 Mac 填写内网 IP，并在设备行选用。选中的 VPN 也参与自动选线，普通上网继续走原来的默认网络。配置中可允许其他应用走系统 VPN 的私有网段。[系统 VPN 设置](docs/WEB-ACCESS.md#private-vpn-lan-access)

两台 Mac 和 Hub 都支持自动续期时，正在使用的配对 Web 页面会在授权到期前续期，原标签页和 WebSocket 可以继续使用。关闭页面后插件会回收连接，撤销设备会立即终止其授权。

使用同一 Hub 和 Google 账号登录后，插件会自动同步设备名称、证书指纹和账号的连接方式。两端插件和 Hub 均支持时，自动模式按实测往返延迟选线，每 10 分钟复测。网络不稳会提前复测，两次检测的启动时间相隔超过 60 秒。也可以在「同账号连接方式」选择「仅使用加密 Hub 中继」。设置对该账号之后发起的连接生效。部署版插件自带 Hub 地址，通用版首次登录需要填写。设备令牌和私钥只保存在各自的 Mac。

## 命令

| 命令 | 作用 |
| --- | --- |
| `dsh-bridge register --hub URL --token T` | 注册本机，保存设备令牌 |
| `dsh-bridge push [--limit N] [--full]` | 默认推送最近 50 个会话；`--full` 读取全部会话，超过显式 `--limit` 或无法完整读取时中止上传 |
| `dsh-bridge serve` | 宿主模式：定时推送 + 保持 long-poll 应答实时请求 |
| `dsh-bridge list [--query Q]` | 列出中转上的会话 |
| `dsh-bridge show <id>` | 打印一条会话的完整内容 |
| `dsh-bridge ui` | 打开 SwiftUI 窗口 |
| `dsh-bridge doctor` | 自检：会话目录、zstd、配置、中转健康 |
| `dsh-bridge config` | 显示配置（令牌打码） |

## 中转服务

零依赖，直接跑：

```bash
BRIDGE_PORT=8787 BRIDGE_DATA_DIR=~/.dsh-bridge/hub-data \
  node apps/server/src/index.js
```

Hub 每分钟将收发字节数、HTTP 请求量、错误数和平均耗时汇总到标准输出，空闲时跳过。Web 中继授权结束时还会记录双向转发量。[查看流量日志](docs/DEPLOY.md#hub-traffic-logs)

远程部署请务必放在 TLS 反代后面（Caddy/nginx/Cloudflare Tunnel），见 [安装说明](docs/INSTALL.md)。Hub 可选用 [发布驱动的自动部署](docs/DEPLOY.md#optional-release-driven-automatic-deployments)，普通推送不会重启服务器。

单独安装 AI-HUB 手机插件后，可以在同一台 Hub 服务器启用 [frp 直连](docs/DEPLOY.md#mobile-plugin-frp)。插件管理 Mac 上的 frpc，服务器按已部署的 Hub tag 选择 frps 版本。

也可以部署[手机中转服务](docs/DEPLOY.md#mobile-protocol-relay)。Hub tag 固定上游 Rust 源码，CI 构建 Linux 二进制。插件通过 WSS 注册，手机使用独立 HTTPS 域名访问中转。

## 一起看

- 协议：[docs/PROTOCOL.md](docs/PROTOCOL.md)（`bridge/1`，全部端点与错误码）
- 架构与取舍：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 安装与排障：[docs/INSTALL.md](docs/INSTALL.md)
- 安全边界：[docs/SECURITY.md](docs/SECURITY.md)
- 给 agent 的安装/验证手册：[AGENTS.md](AGENTS.md)

## 测试

每个 PR 和每次推送到 `main` 都会在 GitHub Actions 运行 Hub、插件、发布工具和 Apple 客户端测试。macOS 任务还会构建 iOS 模拟器应用，并通过本地 Hub 验证实时读取和离线回退。

```bash
(cd apps/server && npm test)   # Hub 鉴权、配对、同步与转发
(cd packages/dsh-cross-device && npm test)  # 插件发布、设备面板和中转
python3 -B -m unittest discover -s scripts -p 'test_*.py'  # 发布选择、校验和回滚
(cd apps/macos && swift test)  # 模型、配置、DSH v4 解析
swift test --package-path apps/ios  # 在 macOS 上测试 iOS 会话读取
bash scripts/e2e.sh           # 原生客户端的 live 与 stored 路径
node scripts/e2e-web.mjs           # 需 dsh CLI；本地双实例、模拟 Google 和中转
DSH_BRIDGE_TEST_PATH=lan node scripts/e2e-web.mjs   # 验证局域网连接和两端日志上报
```

## 已知边界

- 老会话同步不传终端、文件、附件或模型配置。远程 DSH Web 可以使用 DSH 本身开放的能力，两台 Mac 间的网页流量可通过系统 VPN、自动 FRP 或 Hub 端到端加密传输。
- 会话同步是单租户：合法的会话同步令牌可读全部会话；Web 设备令牌不能读取这些会话。
- 会话同步快照不加密，服务端存明文（有上限：每会话 2000 条消息 / 单条 2 万字符）。
- 单进程存储（JSON 原子替换）；不要多实例共享同一目录。
- macOS 宿主和 iOS 客户端继续使用会话同步协议；Web 配对是单独的授权。

## License

MIT
