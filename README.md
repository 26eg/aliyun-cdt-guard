# Aliyun CDT Guard

基于 **Cloudflare Workers + D1** 与 **Linux VPS (`x86_64` / `arm64`)** 双端统一架构的阿里云 CDT 流量监控与止损工具。无需第二台 VPS 即可全免费运行在 Cloudflare Free Tier 上，同时也支持一条命令以隔离沙箱方式部署到备用 VPS 或 Docker 中。

> [!WARNING]
> **当前版本处于测试阶段（Beta）**：核心巡检、双次采样确认、加密与双端逻辑已通过自动化单元测试与本地冒烟验证，但在真实多站点/多地域账户下仍可能存在未覆盖的边界问题。强烈建议先以默认 `MODE=simulate` 或 `readonly` 模式观察运行 1~2 天并核对阿里云控制台数据后，再开启自动停机（`stop`）。

## 核心特性

- **多账号 + 跨站点统一管理**：同时支持 **阿里云国际站 (`intl`)** 与 **中国站 (`cn`)**，可独立勾选 **海外池（含香港 200GB）** 与 **内地池（20GB）** 巡检；后端统一阿里云控制台 `1024` 进制口径，面板支持 `1024 / 1000` 进制实时切换，直接展示**可用余额、本月账单与月底消耗预测**。
- **交互式 RAM 策略生成器 + 零副作用权限探测**：添加账号时可按需勾选功能模块生成单条最小权限 JSON；保存后自动用 `DryRun=true` 探测真实权限，自动开启已授权功能、关闭未授权功能并提示。
- **全地域自动发现 & IPv4/IPv6 双栈**：自动调用官方 `DescribeRegions` 获取中文地域，按巡检间隔滚动扫描并自动命名新实例（如 `账号1丨实例1`）；完整支持 IPv4、双栈与纯 IPv6 实例展示。
- **多实例差异化止损与保活**：
  - `alert_only`：仅发高危告警，不关机（适合安全组全关入站端口、只需提醒切代理的场景）。
  - `stop_keep_charging`：普通停机（保留计算资源与原公网 IP）。
  - `stop_charging`：节省停机（停收 vCPU/内存费，仅留云盘极低存储费；适合 Argo + Tailscale 无固定 IP 依赖架构）。
  - `simulate`：演练模式（达阈值只发模拟止损通知）。
- **防误停与自愈机制**：同账期连续 2 次采样达标才触发、UTC+8 每月 1 日 `00:00–02:00` 禁止停机（防上月缓存误杀）、动作预留与 5 分钟状态对账、可选跨月清零自动开机、定时开关机与**抢占式实例意外停机保活**。
- **实时防护、双向指令与多渠道推送**：抢占回收预警、公网出向 Mbps 告警、每日日报；支持 Telegram（含双向指令 `/status` `/run` `/stop` `/start`）、钉钉、飞书、Bark、自定义 Webhook，支持编辑与启用/停用。
- **加密配置备份 & 分页日志**：支持 AES-256-GCM 加密导出/导入备份；巡检、通知与审计日志支持每页 10 条分页与自定义保留天数（默认 30 天）。
- **安全隐身 Web 控制台**：
  - 仅在配置 `ADMIN_PASSWORD` 后启用，否则全部 HTTP 路由返回 `404`。
  - 支持 **`ADMIN_PATH=auto`（首次启动自动生成随机 UUID 路径并推送通知）** 或自定义隐藏路径，所有非授权路径一律 `404`。
  - 所有存储在 D1 / SQLite 的 AccessKey Secret 与通知密钥均使用 **AES-256-GCM** 加密存储；连续 5 次登录失败锁定 15 分钟。
- **灵活巡检频率**：支持 `1 ~ 60` 分钟在线调整（默认 `5` 分钟），内置 Cloudflare Free Tier 50 次 Subrequest 预算守卫。

---

## 准备：获取阿里云 RAM 密钥与通知凭据

### 1. 创建阿里云 RAM 最小权限子账号
1. 登录阿里云 RAM 控制台（国际站或中国站），创建新用户并勾选 **OpenAPI 调用访问**，记录 `AccessKey ID` 和 `AccessKey Secret`。
2. 授予自定义权限策略（只读/模拟策略与允许自动开关机策略 JSON 见 [运维与安全手册](docs/operations.md)）。

### 2. 配置通知渠道（任选或同时在网页端添加多个）
- **Telegram 私人机器人**：
  1. 私聊 `@BotFather` 发送 `/newbot` 创建机器人，获得 `TELEGRAM_BOT_TOKEN`（如 `123456:ABC...`）。
  2. 私聊 `@userinfobot` 获取你的数字 `Id`，即为 `TELEGRAM_CHAT_ID`，并先向你的新机器人发送 `/start`。
- **钉钉群自定义机器人**：
  1. 在钉钉群设置 → 智能群助手 → 添加「自定义」机器人。
  2. 安全设置勾选 **加签**，获得 `DINGTALK_WEBHOOK` 与 `DINGTALK_WEBHOOK_SECRET`。

---

## 方式一：部署到 Cloudflare Workers（免费额度即可运行）

### 1. 一键部署（公开仓库）
直接点击下方按钮部署到你的 Cloudflare 账号（如需使用你自己 Fork 的仓库，将链接中的 `26eg/aliyun-cdt-guard` 替换为你的用户名与仓库名）：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/26eg/aliyun-cdt-guard)

> **如果先使用私有仓库测试**：`Deploy to Cloudflare` 按钮仅支持公开仓库自动拉取，但**私有仓库完全不影响部署到 Cloudflare**：
> - **方式 A（推荐，Cloudflare Dashboard 自动构建）**：登录 Cloudflare Dashboard → **Workers & Pages** → **Create** → **Import a repository**，授权连接你的 GitHub 私有仓库并直接部署（同样先创建 D1 并填入或绑定 `DB`）。
> - **方式 B（本地 CLI 部署）**：按下方「手动 CLI 部署」步骤在本地执行 `npm run deploy`。

部署向导会自动创建 D1 数据库、绑定环境变量并发布 Worker。一键部署只需填写 **1~2 项**（其余阿里云 AK、实例与推送渠道均在登录后于 Web 控制台可视化配置）：
- `ADMIN_PASSWORD`：**必填**，Web 控制台管理密码。
- `ADMIN_PATH`：**可选（默认已填 `auto`）**，保持 `auto` 直接点部署即可在首次运行时自动生成随机 `/<UUID>` 安全入口；也可直接改为自定义路径（无需输入开头 `/`，如 `my-guard`）。
- *(高级可选)* 如需与登录密码分离数据库加密密钥，部署后可在 Worker **Settings → Variables and Secrets** 追加 `ENCRYPTION_KEY`（未设置时自动基于 `ADMIN_PASSWORD` 派生）。

### 2. 手动 CLI 部署（私有仓库或本地）
```bash
npm ci --cache .npm-cache
npx wrangler d1 create aliyun-cdt-guard
# 将返回的 database_id 填入 wrangler.jsonc
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put ENCRYPTION_KEY
npm run deploy   # Worker 首次请求或 Cron 触发时会自动初始化 D1 表结构（也可手动执行 npm run db:remote）
```

### 3. 获取安全入口并登录
若你在部署时把 `ADMIN_PATH` 改为了自定义路径（如 `my-guard`），直接访问 `https://<你的Worker域名>/my-guard` 输入 `ADMIN_PASSWORD` 即可登录；若保持默认 `auto` 自动生成随机 UUID 路径，可通过以下 **任意一种方式** 获取完整入口：

1. **方式 A（推荐，10 秒查到，不怕错过实时日志）—— 通过 D1 控制台查询**：
   1. 部署成功后，先用浏览器访问一次你的 Worker 根域名（返回 `404` 属正常隔离行为，此请求会自动完成 D1 建表并生成随机安全入口）；
   2. 打开 Cloudflare Dashboard → **存储和数据库（Storage & Databases）→ D1 SQL Database** → 点开新建的数据库 → **控制台（Console）**；
   3. 执行下方 SQL：
      ```sql
      SELECT value FROM settings WHERE key = 'admin_path';
      ```
   4. 将返回的 `value`（例如 `/a1b2c3d4-...`）拼接在 Worker 域名后面访问，输入 `ADMIN_PASSWORD` 登录。
2. **方式 B —— 通过 Worker 实时日志查看**：
   - 等待约 1 分钟触发首次 Cron（或在控制台打开 **Observability / Logs**），搜索 `[aliyun-cdt-guard] Generated secret Web admin path:` 即可看到生成的 `/<UUID>` 路径（若提前配过通知渠道，系统也会自动推送）。

- 强烈建议在 Cloudflare Workers 绑定自定义域名并开启免费的 **Cloudflare Zero Trust Access** 保护。

### 4. 从 Cloudflare 完全卸载
1. 在 Cloudflare Dashboard → **Workers & Pages** → 删除 `aliyun-cdt-guard` Worker（若绑定了自定义域/Access 策略一并移除）。
2. 在 **Storage & Databases → D1 SQL Database** → 删除 `aliyun-cdt-guard` 数据库。
3. 前往阿里云 RAM 控制台禁用或删除对应的子账号 AccessKey。

---

## 方式二：一条命令部署到 Linux VPS（`x86_64` / `arm64`）

### 隔离运行架构说明
VPS 安装脚本严格遵循宿主机零污染隔离原则：
- **私有隔离运行时**：自动下载与本机 CPU 架构（`x86_64` 或 `aarch64/arm64`）匹配的官方 Node.js 22 二进制到 `/opt/aliyun-cdt-guard/node`，**不覆盖或修改宿主机自带的 Node.js / 全局 npm 环境**。
- **专用低权限系统用户**：创建无登录 Shell 的专用系统用户 `cdtguard`，通过 `systemd` 沙箱参数（`ProtectSystem=strict`、`ProtectHome=true`、`PrivateTmp=true`、`NoNewPrivileges=true`）严格限制写入权限仅限于数据库目录。
- **零原生编译依赖**：数据库使用 Node.js 22 内置 `node:sqlite`，无需在 VPS 安装 `gcc`/`python`/`build-essential`。

### 1. 安装
```bash
# 公开仓库一键安装
curl -fsSL https://raw.githubusercontent.com/26eg/aliyun-cdt-guard/main/scripts/install-vps.sh | sudo REPO_URL=https://github.com/26eg/aliyun-cdt-guard.git bash
```
> 若仓库为**私有仓库**，请先通过 SSH Key 或 Deploy Key 将仓库克隆到临时目录，再以 `sudo REPO_URL=git@github.com:26eg/aliyun-cdt-guard.git bash scripts/install-vps.sh` 执行安装。
安装完成后终端会输出：
- 自动生成的初始 `ADMIN_PASSWORD` 与配置文件路径 `/etc/aliyun-cdt-guard/.env`（权限 `0600`）；
- 自动生成的随机 UUID 安全入口 URL（默认仅监听 `127.0.0.1:8787`，建议通过 Tailscale / Cloudflare Tunnel / Caddy 反代访问）。

### 2. 日常运维命令
```bash
# 查看运行状态与安全入口日志
sudo systemctl status aliyun-cdt-guard
sudo journalctl -u aliyun-cdt-guard -f

# 修改配置（例如端口、监听地址或密码）后重启
sudo nano /etc/aliyun-cdt-guard/.env
sudo systemctl restart aliyun-cdt-guard

# 一键更新代码到最新版本
sudo bash /opt/aliyun-cdt-guard/app/scripts/install-vps.sh --update
```

### 3. 卸载 VPS 部署（两种方式）
- **保留配置与数据库卸载**（仅停止服务并删除程序与隔离 Node.js 运行时）：
  ```bash
  sudo bash /opt/aliyun-cdt-guard/app/scripts/install-vps.sh --uninstall
  ```
- **彻底零残留卸载**（删除 systemd 服务、`/opt/aliyun-cdt-guard`、`/etc/aliyun-cdt-guard`、`/var/lib/aliyun-cdt-guard` 及专用用户 `cdtguard`）：
  ```bash
  sudo bash /opt/aliyun-cdt-guard/app/scripts/install-vps.sh --purge
  ```
  > 若本地安装目录已被移除，也可直接执行远程脚本清理：
  > `curl -fsSL https://raw.githubusercontent.com/26eg/aliyun-cdt-guard/main/scripts/install-vps.sh | sudo bash -s -- --purge`

---

## 方式三：Docker Compose 部署与完全卸载（`amd64` / `arm64`）

### 1. 启动与更新
```bash
cp .env.example .env
# 编辑 .env，至少修改 ADMIN_PASSWORD 与 ENCRYPTION_KEY
docker compose up -d
docker compose logs -f   # 查看自动生成的 /<UUID> 安全入口
```
更新版本：
```bash
git pull && docker compose up -d --build
```

### 2. Docker 彻底零残留卸载
Docker 部署的运行环境、依赖和进程全部隔离在容器内；执行以下命令即可 100% 清理容器、镜像、网络与本地持久化数据：
```bash
docker compose down --rmi all --volumes --remove-orphans
# 如确认不再保留历史监控数据与配置，删除本地目录中的持久化文件：
rm -rf ./data .env
```

---

## 本地开发与自动化验证

要求 Node.js `22.18+`，所有依赖安装在本项目目录内：

```bash
npm ci --cache .npm-cache
npm run check
npm test
npm run db:local
npm run build:check
```

更多关于 **安全组零端口 + Tailscale + Argo 最佳实践**、**单条最小权限 RAM 策略与权限对照表**、**Telegram 双向指令配置**、**v1.1 D1 升级迁移**、**Cloudflare Free Tier 额度测算** 以及 **阿里云抢占实例开鸡与初始化优化参考**，请参阅 [运维与安全手册](docs/operations.md) 与 [版本变更记录](docs/CHANGELOG.md)。

---

## 免责声明

本项目仅供学习与技术交流使用。

虽然我们在设计中尽力适配并兜底了防误停、跨月清零保护、网络/API 异常重试与预算守卫等机制，但本项目**按“现状（AS IS）”提供**，作者及贡献者不对因脚本缺陷、云厂商 API 变更、网络阻断、依赖异常或配置错误导致的任何流量超额、资源停机损失及产生费用承担直接或间接责任。

**强烈建议**同时在阿里云费用中心后台配置 **「预算管理 / 费用预警」** 作为最后的财务防线。

---

## 致谢与参考项目

本项目采用独立的双端统一架构重新实现，在功能设计与运维思路上受以下开源项目启发，特此致谢：

- [imengying/CDT-Monitor](https://github.com/imengying/CDT-Monitor)
- [afoim/cf-worker-aliyun-cdt-tracker](https://github.com/afoim/cf-worker-aliyun-cdt-tracker)
- [lillinlin/AliCDT-Manager](https://github.com/lillinlin/AliCDT-Manager)
- [10000ge10000/aliyun_monitor](https://github.com/10000ge10000/aliyun_monitor)
- [wang4386/CDT-Monitor](https://github.com/wang4386/CDT-Monitor)

---

## 源码、许可与开发署名

- **开源协议**：本项目基于 [MIT License](LICENSE) 开源。
- **开发署名**：核心架构、双端适配与自动化测试由 AI 编码助手协同设计并实现，欢迎按 MIT 协议自由修改与二次分发。
