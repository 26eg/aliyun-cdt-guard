# 运维与安全配置手册

## 1. 安全入口 (`ADMIN_PATH`) 与控制台安全机制

- **开关控制**：仅当环境变量/Secret 设置了 `ADMIN_PASSWORD` 时启用 Web 控制台；未设置时所有 HTTP 请求直接返回 `404`。
- **路径隐身**：
  - `ADMIN_PATH` 留空（默认，也兼容 `auto`）：首次访问任意路径或触发 Cron 时自动生成 `/${UUID}` 随机入口路径并写入数据库，同时输出到运行日志并向已配置渠道推送一次通知（仅通知路径，绝不发送密码）。若未配置通知渠道且忘记路径，可直接访问一次 Worker 根域名（返回 404 即已完成生成），再到 Cloudflare D1 **控制台（Console）** 执行 `SELECT value FROM settings WHERE key = 'admin_path';` 获取入口路径。
  - 自定义路径（例如填写 `my-guard`，无需输入开头 `/`）：系统自动规范化为 `/my-guard` 并锁定，在网页设置中禁止修改。
  - 访问除 `<ADMIN_PATH>` 及 `<ADMIN_PATH>/api/*` 之外的任何路径（包括 `/`），一律返回纯 `404 Not Found`，不泄露任何跳转或路径线索。
- **认证与防爆破**：登录密码使用恒定时间比对；同一来源连续失败 5 次自动锁定 15 分钟；会话 Cookie 启用 `HttpOnly; SameSite=Strict`（HTTPS 下自动启用 `Secure`）及 HMAC-SHA256 防篡改签名。
- **静态加密**：所有写入 D1 / SQLite 的阿里云 `AccessKeySecret` 与通知渠道密钥均使用 `AES-256-GCM` 加密存储，API 永远只回传脱敏掩码。
- **零信任叠加（推荐）**：在 Cloudflare Workers 绑定自定义域名后，可免费开启 **Cloudflare Zero Trust Access**（50 用户内免费），在边缘节点再加一层邮箱 OTP / GitHub 登录验证。

---

## 2. 零入站端口安全组 + Argo + Tailscale 与 CDT 防反薅说明

1. **阿里云安全组入站全关（含 SSH 和 ICMP）**：
   - CDT 仅对**公网出方向（Outbound）**流量计费，入方向流量免费。
   - 安全组清空入站规则后，外部扫描、ICMP Flood 与入方向 DDoS 在虚拟交换机层直接被丢弃，ECS 不产生回包，因此**外部无法通过直接攻击你的公网 IP 来消耗 CDT 额度**。
   - `tailscaled` 和 `cloudflared`（Argo）均为 VPS 主动出站建立长连接，在零入站端口下可正常工作。
2. **为什么仍建议配置阈值告警 / 自动停机？**
   - 经由 **Argo 隧道**转发给客户端的代理下行流量（VPS 从目标站拉取 -> 通过 Argo 发回 Cloudflare 边缘）属于 **ECS 公网出方向流量**，完整计入 CDT 200GB 额度。
   - 若设备忘记断开代理（大文件下载/系统更新）、Argo 临时域名泄露或本机脚本异常外发，零入站防火墙无法拦截主动出向流量。
   - **推荐策略**：
     - 如果你倾向**平时不关机，收到提醒自己断节点**：将实例策略设为 `alert_only`，设 160GB 预警 + 180GB 强提醒。
     - 如果你希望**彻底兜底防超额扣费**：将实例设为 `stop_charging`（节省停机）或 `stop_keep_charging`（普通停机），配合 `180 GB` 阈值自动止损。由于你使用 Argo + Tailscale，不依赖固定公网 IP，使用 `stop_charging` 可在停机期间免收计算费（仅注意下月东京抢占式库存波动风险）。

---

## 3. 阿里云 RAM 单条最小权限策略（必选 + 可选对照）

严禁使用阿里云主账号 AccessKey，也不建议挂接过宽的 `AliyunECSFullAccess`（含删除/释放机器、买新机器、改防火墙权限）。请创建一个专用 RAM 子账号，按下面 4 步**只授予 1 条自定义策略**：

1. 登录阿里云 RAM 控制台 → **权限管理 → 权限策略 → 创建权限策略**；
2. 切到 **脚本编辑**，粘贴下方 JSON（也可直接在网页端「添加账号」弹窗内勾选需求后一键复制）：
3. 保存策略后，进入 **身份管理 → 用户 → 添加权限**，仅勾选该自定义策略；
4. 添加账号到本工具后，系统会执行零副作用探测（开关机使用 `DryRun=true`），**自动开启已授权功能、关闭未授权功能**。

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "cdt:ListCdtInternetTraffic",
        "ecs:DescribeInstances",
        "ecs:DescribeRegions",
        "ecs:StopInstance",
        "ecs:StartInstance",
        "ecs:RebootInstance",
        "cms:QueryMetricList",
        "cms:DescribeMetricList",
        "cms:DescribeSystemEventAttribute",
        "bss:DescribeAcccount",
        "bss:DescribeBillList"
      ],
      "Resource": "*"
    }
  ]
}
```

| 权限分组 | Action 列表 | 是否必选 | 对应工具功能 | 未授权时行为 |
| --- | --- | --- | --- | --- |
| **核心监控** | `cdt:ListCdtInternetTraffic`、`ecs:DescribeInstances` | **必选** | CDT 流量、实例状态与 IPv4/IPv6 获取 | 提示缺失核心权限 |
| **全地域发现** | `ecs:DescribeRegions` | 可选 | 同步官方全量地域与中文名 | 回退使用内置 30+ 地域词典 |
| **开关机控制** | `ecs:StopInstance`、`ecs:StartInstance`、`ecs:RebootInstance` | 可选 | 超阈值停机、跨月自启、定时开关机、抢占保活、手动控机 | 自动降级锁定 `readonly` |
| **云监控增强** | `cms:QueryMetricList`、`cms:DescribeMetricList`、`cms:DescribeSystemEventAttribute` | 可选 | 实时公网出向速率突增告警、抢占回收预警 | 自动关闭云监控采集 |
| **费用与余额** | `bss:DescribeAcccount`（阿里云官方拼写为三个 `c`）、`bss:DescribeBillList` | 可选 | 总览展示账户余额/本月税前费用、每日日报账单 | 自动关闭费用采集 |

---

## 4. Telegram 双向指令 & Cloudflare Access 放行

在 Telegram 渠道启用双向指令后，支持直接私聊机器人发送：
- `/status`：查看全部账号 CDT 用量（1024 GB）、余额、月底预测与实例状态；
- `/run`：立即触发一次巡检；
- `/stop <实例ID或后4位>` / `/stop_charging <实例ID或后4位>` / `/start <实例ID或后4位>`：远程控机。

> [!IMPORTANT]
> **Cloudflare Workers + Access 注意事项**：
> - Workers 版采用 Webhook 接收 TG 指令（在渠道列表点「启用TG指令」自动注册）。
> - 若你开启了 **Cloudflare Access（保护所有流量）**，请在 Zero Trust Access 中为路径 `<你的安全入口>/api/tg-webhook` 添加一条 **Bypass** 放行规则（该接口自带 `X-Telegram-Bot-Api-Secret-Token` 与管理员 `CHAT_ID` 双校验，其他路径仍受 Access 保护）。
> - **Linux VPS / Docker 部署**直接使用 `getUpdates` 主动长轮询，无需公网域名或 Webhook，零端口暴露即可运行。

---

## 5. 数据库初始化与升级

- Worker 在首次收到 HTTP 请求或触发 Cron 时检查并升级 D1。VPS / Docker 在进程启动时应用 SQLite 迁移。新增的 `instance_power` 表记录保活状态和已知停机来源，旧账号、实例和日志可继续读取。
- 本地 D1 可用 `npm run db:local` 逐次应用迁移。检查旧库升级时，使用独立的本地数据库或测试副本。

---

## 6. Cloudflare Free Tier 免费额度与 30 天日志估算

| 资源 | 免费额度上限 | 默认 5 分钟巡检估算 | 1 分钟巡检估算 |
| --- | --- | --- | --- |
| Workers 请求数 | 100,000 次/天 | ~288 次/天（唤醒 1,440 次，非到期分钟极速跳过） | 1,440 次/天 (1.44%) |
| Workers CPU | 10 ms / 次 | ~1–3 ms / 次（外部 API 等待不计入 CPU） | ~1–3 ms / 次 |
| 单次外部 `fetch()` | 50 次 / 次 | 单账号约 4–8 次 | 单账号约 4–8 次 |
| D1 读取行数 | 5,000,000 行/天 | < 0.3%（分页带索引） | < 1.5% |
| D1 写入行数 | 100,000 行/天 | < 3% | ~8.6% (~8,600 行/天) |
| D1 存储占用（保留 30 天） | 500 MB 单库 | ~2–4 MB (< 1%) | ~10.5 MB (~2.1%) |

- 可直接在 Web 控制面板「巡检与安全入口」随时调整 `1 ~ 60` 分钟巡检间隔与 `1 ~ 365` 天日志保留期，无需重新部署。
- Workers 每次巡检最多使用 40 次外部请求和 50 次 D1 调用，并为结束记录预留 D1 调用。先采集 CDT 和已纳管 ECS，再安排辅助采集与地域发现。达到预算时，巡检日志显示 `partial_budget`，后续轮次继续巡检。日志搜索扫描当前分类的保留记录，读取行数随保留期和日志量增长。

---

## 7. 账期、CDT 读数和保活排查

- **面板时区**在「巡检与安全入口」设置，默认北京时间。账期、月初保护、定时开关机和日报调度使用 UTC+8。备份会保存面板时区。
- **CDT 本月暂无数据**表示本月还没有可用读数。面板会显示最近一次有效读数及其日期。月初两小时内的读数作参考，跨月请求按新账期补查。同月计数回退时保留上次通过校验的值。查询、补查和任何读取失败都只计作当轮一次，连续 3 轮采集失败后推送，恢复后推送一次。可用错误码或 RequestId 搜索对应记录。
- **抢占保活**适用于已启用保活的 Spot 实例，要求本轮拿到低于阈值的有效 CDT 样本，并观测到从运行到停机或查到关联的近期抢占预警。面板、Telegram、定时或止损发出的停机都会记录来源。阿里云控制台或其他工具发出的停机可能被判定为意外停机。首次纳管已经停机的实例会记录来源待核对。
- **核对开机结果**可在通知事件及操作审计中搜索实例名或 RequestId。请求受理后，巡检观测到 `Running` 才确认成功。观测超过 10 分钟或两个巡检间隔中的较长值仍未确认时，收到「未确认」。有匹配的阿里云 `Instance:StateChange` 时，通知给出两次云状态变化间隔。只有巡检数据时，通知列出观测时间。ActionTrail 中的 `StopInstance` 调用可查看 `DryRun`、错误码和 RequestId。[ECS 系统事件](https://www.alibabacloud.com/help/en/ecs/user-guide/overview-of-ecs-system-events) · [ActionTrail 事件详情](https://www.alibabacloud.com/help/en/actiontrail/user-guide/management-event-structure)

---

## 8. 参考资料（开机器与系统优化）

- 阿里云 CDT 抢占式实例创建与基础配置参考：[NodeSeek 相关教程](https://www.nodeseek.com/post-995502-1)
- 服务器完成初始化后的系统优化脚本参考：[BeacherZ/vps99.sh](https://github.com/BeacherZ/vps99.sh)
