import { CDT_STATUS_LABELS } from "./cdt.ts";
import { BILLING_TIME_ZONE } from "./time.ts";

export function renderDashboardHtml(basePath: string): string {
  const safeBase = basePath === "/" ? "" : basePath;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Aliyun CDT Guard 控制台</title>
  <style>
    :root {
      --bg: #0b1020; --card: #131a2e; --card2: #19223c; --border: #273252;
      --text: #e6edf7; --muted: #93a1be; --accent: #3b82f6; --accent2: #60a5fa;
      --ok: #10b981; --warn: #f59e0b; --danger: #ef4444;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f3f6fb; --card: #ffffff; --card2: #f8fafc; --border: #dbe3ef;
        --text: #0f172a; --muted: #64748b; --accent: #2563eb; --accent2: #3b82f6;
        --ok: #059669; --warn: #d97706; --danger: #dc2626;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; min-height: 100vh; display: flex; flex-direction: column; }
    .container { max-width: 1220px; width: 100%; margin: 0 auto; padding: 20px 16px 32px; flex: 1; }
    .hidden { display: none !important; }
    .topbar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 20px; }
    .brand { display: flex; align-items: center; gap: 10px; font-size: 20px; font-weight: 700; flex-wrap: wrap; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--card2); border: 1px solid var(--border); color: var(--muted); }
    .badge.ok { color: var(--ok); border-color: rgba(16,185,129,.4); }
    .badge.warn { color: var(--warn); border-color: rgba(245,158,11,.4); }
    .badge.danger { color: var(--danger); border-color: rgba(239,68,68,.4); }
    .tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
    .tab { background: transparent; border: 1px solid transparent; color: var(--muted); padding: 7px 14px; border-radius: 8px; cursor: pointer; font-size: 14px; font-weight: 600; }
    .tab.active { background: var(--card); border-color: var(--border); color: var(--text); }
    .subtabs { display: flex; gap: 8px; margin-bottom: 14px; flex-wrap: wrap; }
    .subtab { background: var(--card2); border: 1px solid var(--border); color: var(--muted); padding: 5px 12px; border-radius: 8px; cursor: pointer; font-size: 13px; font-weight: 600; }
    .subtab.active { background: var(--accent); border-color: var(--accent); color: #fff; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(310px, 1fr)); gap: 16px; margin-bottom: 18px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    .card h3 { margin: 0 0 10px; font-size: 15px; display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .progress-wrap { height: 10px; background: var(--card2); border-radius: 999px; overflow: hidden; margin: 8px 0; border: 1px solid var(--border); }
    .progress-bar { height: 100%; background: var(--accent); transition: width .3s ease; }
    .progress-bar.warn { background: var(--warn); }
    .progress-bar.danger { background: var(--danger); }
    .row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .ops-stack { display: flex; flex-direction: column; gap: 5px; }
    .ops-row { display: flex; gap: 5px; flex-wrap: nowrap; }
    .between { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    button { background: var(--accent); color: #fff; border: none; border-radius: 8px; padding: 7px 13px; font-size: 13px; font-weight: 600; cursor: pointer; }
    button:hover { opacity: .92; }
    button:disabled { opacity: .45; cursor: not-allowed; }
    button.secondary { background: var(--card2); color: var(--text); border: 1px solid var(--border); }
    button.danger { background: var(--danger); }
    button.warn { background: var(--warn); color: #111; }
    button.sm { padding: 4px 9px; font-size: 12px; }
    .pill-btn { padding: 4px 10px; font-size: 12px; border-radius: 999px; background: var(--card2); color: var(--text); border: 1px solid var(--border); }
    .legend-btn { background: var(--card2); border: 1px solid var(--border); border-radius: 999px; padding: 3px 10px; font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; color: var(--text); }
    .legend-btn.off { opacity: .42; text-decoration: line-through; }
    .seg-group { display: inline-flex; background: var(--card2); border: 1px solid var(--border); border-radius: 8px; padding: 2px; gap: 2px; }
    .seg-btn { background: transparent; color: var(--muted); border: none; padding: 4px 9px; border-radius: 6px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .seg-btn:hover { color: var(--text); opacity: 1; }
    .seg-btn.active { background: var(--accent); color: #fff; }
    .chart-stage { position: relative; width: 100%; min-height: 225px; }
    .chart-tooltip { position: absolute; top: 10px; left: 0; pointer-events: none; background: var(--card); border: 1px solid var(--border); border-radius: 9px; padding: 8px 11px; font-size: 12px; box-shadow: 0 10px 26px rgba(0,0,0,.35); z-index: 20; min-width: 175px; white-space: nowrap; }
    .chart-tooltip-time { font-weight: 700; margin-bottom: 5px; color: var(--text); border-bottom: 1px solid var(--border); padding-bottom: 4px; }
    .chart-tooltip-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 3px 0; }
    input, select, textarea { width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--card2); color: var(--text); font-size: 13px; }
    label { display: block; font-size: 12px; color: var(--muted); margin: 8px 0 4px; }
    label.inline { display: inline-flex; align-items: center; gap: 6px; margin: 4px 10px 4px 0; color: var(--text); cursor: pointer; }
    label.inline input { width: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); vertical-align: middle; }
    th { color: var(--muted); font-weight: 600; font-size: 12px; white-space: nowrap; }
    .table-wrap { overflow-x: auto; }
    .login-box { max-width: 390px; width: 100%; margin: 72px auto auto; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 24px; }
    .muted { color: var(--muted); font-size: 12px; }
    .toast { position: fixed; right: 18px; bottom: 18px; background: var(--card); border: 1px solid var(--accent); padding: 10px 14px; border-radius: 10px; font-size: 13px; z-index: 99; box-shadow: 0 8px 24px rgba(0,0,0,.35); max-width: 460px; }
    .modal-bg { position: fixed; inset: 0; background: rgba(0,0,0,.58); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 50; }
    .modal { width: 100%; max-width: 600px; max-height: 92vh; overflow-y: auto; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 18px; }
    svg.chart { width: 100%; height: 225px; display: block; touch-action: pan-y; }
    pre.policy-box { background: var(--card2); border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-size: 11px; overflow-x: auto; margin: 6px 0; color: var(--text); }
    .pager { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-top: 12px; flex-wrap: wrap; }
    .log-search { margin-bottom: 8px; }
    .log-search input { flex: 1 1 180px; width: auto; }
    .log-jump input { width: 5.5rem; }
    footer.site-footer { text-align: center; color: var(--muted); font-size: 12px; padding: 20px 16px 26px; border-top: 1px solid var(--border); margin-top: auto; }
    footer.site-footer p { margin: 4px 0; }
    footer.site-footer a { color: var(--accent2); text-decoration: none; margin: 0 6px; }
    footer.site-footer a:hover { text-decoration: underline; }
    .region-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .region-tag { font-size: 12px; background: var(--card2); border: 1px solid var(--border); border-radius: 6px; padding: 2px 8px; }
    .spinner { display: inline-block; width: 14px; height: 14px; border: 2px solid currentColor; border-top-color: transparent; border-radius: 50%; animation: spin .75s linear infinite; vertical-align: -2px; margin-right: 6px; }
    .loading-stage { display: flex; align-items: center; gap: 12px; padding: 14px; background: var(--card2); border: 1px solid var(--border); border-radius: 10px; font-size: 13px; margin: 10px 0; }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <div id="login-view" class="login-box hidden">
    <h2 style="margin:0 0 6px;">Aliyun CDT Guard</h2>
    <p class="muted" style="margin:0 0 16px;">请输入管理密码以访问安全控制台</p>
    <form id="login-form">
      <label>管理密码</label>
      <input id="login-pwd" type="password" autocomplete="current-password" required />
      <div id="login-err" class="muted" style="color:var(--danger);margin-top:8px;"></div>
      <button type="submit" style="width:100%;margin-top:14px;padding:10px;">登录控制台</button>
    </form>
  </div>

  <div id="app-view" class="container hidden">
    <div class="topbar">
      <div class="brand">
        <span>🛡️ Aliyun CDT Guard</span>
        <span id="poll-badge" class="badge">巡检: 5m</span>
        <button id="btn-unit-toggle" class="pill-btn" title="切换流量进制：1024 进制与阿里云控制台一致，1000 进制为十进制 GB">进制: 1024 (阿里云)</button>
      </div>
      <div class="row">
        <button id="btn-run-now" title="立即向阿里云 OpenAPI 发起一轮实时采样、状态刷新与策略检查">立即巡检</button>
        <button id="btn-refresh" class="secondary" title="仅重新读取本地 D1/SQLite 已保存数据刷新页面，不请求阿里云 API">刷新数据</button>
        <button id="btn-logout" class="secondary">退出</button>
      </div>
    </div>

    <div class="tabs">
      <button class="tab active" data-tab="overview">总览与实例</button>
      <button class="tab" data-tab="accounts">账号管理</button>
      <button class="tab" data-tab="channels">推送渠道</button>
      <button class="tab" data-tab="settings">巡检与安全入口</button>
      <button class="tab" data-tab="logs">审计与通知日志</button>
    </div>

    <section id="tab-overview">
      <div id="quota-cards" class="grid"></div>
      <div class="card" style="margin-bottom:18px;">
        <div class="between" style="margin-bottom:8px;">
          <h3 style="margin:0;">
            <span>流量趋势 (<span id="chart-unit-label">GB · 1024</span>)</span>
            <span id="chart-time-zone" class="muted"></span>
            <span id="chart-gran-badge" class="badge"></span>
          </h3>
          <div class="row">
            <div class="seg-group" id="chart-range-group">
              <button type="button" class="seg-btn" data-range="6h">近6小时</button>
              <button type="button" class="seg-btn active" data-range="24h">近24小时</button>
              <button type="button" class="seg-btn" data-range="7d">近7天</button>
              <button type="button" class="seg-btn" data-range="month">本月</button>
            </div>
            <div class="seg-group" id="chart-mode-group">
              <button type="button" class="seg-btn active" data-mode="cumulative">累计</button>
              <button type="button" class="seg-btn" data-mode="delta">增量</button>
            </div>
          </div>
        </div>
        <div class="between" style="margin-bottom:10px;">
          <span class="row" id="chart-legend"></span>
          <span class="muted" id="chart-meta"></span>
        </div>
        <div id="chart-box" class="chart-stage muted">暂无历史采样数据</div>
      </div>
      <div class="card">
        <h3>
          <span>托管 ECS 实例</span>
          <div class="row">
            <select id="inst-acc-filter" style="width:auto;padding:4px 8px;font-size:12px;">
              <option value="all">全部账号</option>
            </select>
            <button class="sm" id="btn-add-inst">+ 手动添加实例</button>
          </div>
        </h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>账号 / 名称</th><th>地域 / 实例ID</th><th>状态 / 公网IP</th><th>出向速率</th><th>止损策略</th><th>跨月自启</th><th>操作</th></tr>
            </thead>
            <tbody id="inst-tbody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <section id="tab-accounts" class="hidden">
      <div class="card" style="margin-bottom:16px;">
        <h3><span>阿里云账号 (支持国际站 + 中国站)</span><button class="sm" id="btn-add-acc">+ 添加账号</button></h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>名称 / 权限能力</th><th>站点</th><th>AccessKey</th><th>模式</th><th>启用的配额池</th><th>操作</th></tr>
            </thead>
            <tbody id="acc-tbody"></tbody>
          </table>
        </div>
      </div>
      <div class="card">
        <h3>4 种运行模式说明</h3>
        <div class="grid" style="margin-bottom:0;grid-template-columns:repeat(auto-fit, minmax(220px, 1fr));">
          <div style="background:var(--card2);padding:10px 12px;border-radius:8px;border:1px solid var(--border);">
            <strong>1. readonly（只读巡检）</strong>
            <div class="muted">仅采集 CDT 流量、实例状态、速率与抢占预警并推送通知，<strong>绝不调用关机/开机接口</strong>。</div>
          </div>
          <div style="background:var(--card2);padding:10px 12px;border-radius:8px;border:1px solid var(--border);">
            <strong>2. simulate（模拟止损，默认）</strong>
            <div class="muted">在测试与观察期使用：达到停机阈值时推送“模拟止损触发”通知，<strong>不会真实关机</strong>。</div>
          </div>
          <div style="background:var(--card2);padding:10px 12px;border-radius:8px;border:1px solid var(--border);">
            <strong>3. stop（自动停机）</strong>
            <div class="muted">正式启用：连续 2 次采样达停机阈值时按实例策略自动执行停机（设为「仅告警不关机」的实例仍只告警）。</div>
          </div>
          <div style="background:var(--card2);padding:10px 12px;border-radius:8px;border:1px solid var(--border);">
            <strong>4. paused（暂停巡检）</strong>
            <div class="muted">临时暂停该账号的所有自动巡检、动作与通知（仍可在总览页手动控制实例）。</div>
          </div>
        </div>
      </div>
    </section>

    <section id="tab-channels" class="hidden">
      <div class="card">
        <h3><span>消息通知渠道</span><button class="sm" id="btn-add-ch">+ 添加渠道</button></h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>名称</th><th>类型</th><th>脱敏配置</th><th>状态</th><th>操作</th></tr>
            </thead>
            <tbody id="ch-tbody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <section id="tab-settings" class="hidden">
      <div class="grid">
        <div class="card">
          <h3>系统巡检与安全入口设置</h3>
          <form id="settings-form">
            <label>自动巡检间隔（分钟，支持 1 ~ 60，默认 5）</label>
            <input id="set-interval" type="number" min="1" max="60" required />
            <label>每日汇总日报发送时间（UTC+8 小时，0 ~ 23）</label>
            <input id="set-report-hour" type="number" min="0" max="23" required />
            <label for="set-time-zone">面板显示时区</label>
            <select id="set-time-zone" aria-describedby="time-zone-note">
              <option value="Asia/Shanghai">北京时间（UTC+8）</option>
              <option value="local">浏览器时区</option>
              <option value="UTC">UTC</option>
              <option value="custom">指定 IANA 时区</option>
            </select>
            <input id="set-time-zone-custom" class="hidden" type="text" maxlength="100" placeholder="例 Europe/Berlin" aria-label="IANA 时区" disabled />
            <div id="time-zone-note" class="muted">账期、日报与定时开关机使用 UTC+8。</div>
            <label>巡检与审计日志保留天数（1 ~ 365，默认 30 天）</label>
            <input id="set-retention-days" type="number" min="1" max="365" required />
            <label class="inline" style="margin-top:10px;">
              <input id="set-tg-cmd" type="checkbox" /> 启用 Telegram 双向指令（/status /run /stop /start）
            </label>
            <label>安全入口路径（无需输入开头“/”，如 my-guard；留空保存将生成随机 UUID）</label>
            <div class="row">
              <input id="set-admin-path" type="text" style="flex:1;" />
              <button type="button" id="btn-gen-uuid" class="secondary">随机生成 UUID</button>
            </div>
            <div id="set-path-note" class="muted" style="margin-top:6px;"></div>
            <div style="margin-top:16px;">
              <button type="submit">保存设置</button>
            </div>
          </form>
        </div>
        <div class="card">
          <h3>自动扫描地域清单（官方同步只读）</h3>
          <p class="muted" style="margin-top:0;">巡检时自动联动巡检间隔，优先扫描已有实例与 CDT 活跃地域，并按批次滚动扫描全量官方地域自动发现新实例（支持中国站与国际站）：</p>
          <div style="margin-bottom:10px;">
            <strong style="font-size:13px;">海外及港澳台池 (200 GB 池)</strong>
            <div id="regions-overseas" class="region-tags"></div>
          </div>
          <div>
            <strong style="font-size:13px;">中国内地池 (20 GB 池)</strong>
            <div id="regions-mainland" class="region-tags"></div>
          </div>
          <hr style="border:none;border-top:1px solid var(--border);margin:16px 0;" />
          <h3 style="margin-top:0;">加密配置备份与恢复</h3>
          <p class="muted" style="margin-top:0;">使用 AES-256-GCM 加密导出账号、实例、推送渠道与设置，不含明文密钥，可用于迁移或备份。</p>
          <div class="row">
            <input id="backup-pass" type="password" placeholder="可选备份口令（留空则使用系统主密钥）" style="flex:1;" />
            <button type="button" id="btn-export-backup">导出加密备份</button>
          </div>
          <div class="row" style="margin-top:10px;">
            <input id="backup-file" type="file" accept=".json" style="flex:1;" />
            <button type="button" id="btn-import-backup" class="secondary">导入恢复</button>
          </div>
        </div>
      </div>
    </section>

    <section id="tab-logs" class="hidden">
      <div class="card">
        <h3>
          <span>巡检、通知与操作审计日志</span>
          <span class="muted" id="log-time-zone"></span>
        </h3>
        <div class="subtabs">
          <button class="subtab active" data-logtab="runs">巡检日志</button>
          <button class="subtab" data-logtab="events">通知事件</button>
          <button class="subtab" data-logtab="audits">操作审计</button>
        </div>
        <form id="log-search-form" class="row log-search" role="search">
          <input id="log-query" type="search" maxlength="120" placeholder="搜索账号、实例、错误码或 RequestId" aria-label="日志关键词" />
          <button type="submit" class="sm">搜索</button>
          <button type="button" class="sm secondary" id="log-clear">清除</button>
        </form>
        <div id="logs-content" class="muted">加载中...</div>
        <nav class="pager" aria-label="日志分页">
          <div class="row">
            <button type="button" class="sm secondary" id="log-first">首页</button>
            <button type="button" class="sm secondary" id="log-prev">上一页</button>
            <button type="button" class="sm secondary" id="log-next">下一页</button>
            <button type="button" class="sm secondary" id="log-last">尾页</button>
          </div>
          <span id="log-page-info" class="muted" role="status"></span>
          <form id="log-jump" class="row log-jump">
            <input id="log-page-number" type="number" step="1" min="1" required aria-label="跳转页码" />
            <button type="submit" class="sm secondary" id="log-go">跳转</button>
          </form>
        </nav>
      </div>
    </section>
  </div>

  <footer class="site-footer">
    <p>
      <a href="https://github.com/26eg/aliyun-cdt-guard" target="_blank" rel="noopener">GitHub 仓库</a> ·
      <a href="https://github.com/26eg/aliyun-cdt-guard/blob/main/LICENSE" target="_blank" rel="noopener">MIT 开源许可</a>
    </p>
    <p>© 2026 26eg · Aliyun CDT Guard</p>
    <p>Designed by 26eg · AI-assisted development (Orchestrator Gemini 4 Neon High)</p>
  </footer>

  <div id="modal-bg" class="modal-bg hidden">
    <div class="modal" id="modal-body"></div>
  </div>
  <div id="toast" class="toast hidden"></div>

  <script>
    window.__BASE_PATH__ = ${JSON.stringify(safeBase)};
    const BASE = window.__BASE_PATH__;
    const DEFAULT_TIME_ZONE = ${JSON.stringify(BILLING_TIME_ZONE)};
    const CDT_STATUS = ${JSON.stringify(CDT_STATUS_LABELS)};
    let state = {
      overview: null,
      unitBase: localStorage.getItem("cdt_unit_base") === "1000" ? 1000 : 1024,
      chartRange: ["6h", "24h", "7d", "month"].includes(localStorage.getItem("cdt_chart_range") || "") ? localStorage.getItem("cdt_chart_range") : "24h",
      chartMode: localStorage.getItem("cdt_chart_mode") === "delta" ? "delta" : "cumulative",
      historyBucketMs: 600000,
      hiddenSeries: new Set(),
      instAccFilter: "all",
      logTab: "runs",
      logPage: 1,
      logTotalPages: 1,
      logQuery: "",
      logRequest: 0,
      logResult: null,
      timeZone: DEFAULT_TIME_ZONE,
    };

    const STATUS_ZH = { Running: "运行中", Stopped: "已停止", Starting: "启动中", Stopping: "停止中", Missing: "未找到" };
    const POLICY_ZH = { stop_keep_charging: "普通停机", stop_charging: "节省停机", alert_only: "仅告警不关机" };
    const CH_TYPE_ZH = { telegram: "Telegram", dingtalk_webhook: "钉钉 Webhook", dingtalk_app: "钉钉应用", feishu: "飞书", bark: "Bark", webhook: "自定义 Webhook" };

    const $ = (id) => document.getElementById(id);
    let timeFormatters = null;
    function setTimeZone(zone) {
      if (state.timeZone === zone && timeFormatters) return;
      const options = zone === "local" ? {} : { timeZone: zone };
      timeFormatters = {
        date: new Intl.DateTimeFormat("sv-SE", { ...options, dateStyle: "short" }),
        minute: new Intl.DateTimeFormat("sv-SE", { ...options, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
        second: new Intl.DateTimeFormat("sv-SE", { ...options, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset" }),
      };
      state.timeZone = zone;
      const resolved = timeFormatters.date.resolvedOptions().timeZone;
      const label = zone === DEFAULT_TIME_ZONE ? "北京时间（UTC+8）" : zone === "local" ? "浏览器时区（" + resolved + "）" : zone;
      $("log-time-zone").textContent = label;
      $("chart-time-zone").textContent = label;
    }
    function fmtDate(ts) { return timeFormatters.date.format(ts); }
    function fmtTimestamp(ts) { return fmtDate(ts) + " " + timeFormatters.second.format(ts); }
    function updateTimeZoneInput() {
      const custom = $("set-time-zone").value === "custom";
      const input = $("set-time-zone-custom");
      input.classList.toggle("hidden", !custom);
      input.disabled = !custom;
      input.required = custom;
    }
    setTimeZone(DEFAULT_TIME_ZONE);
    let toastTimer = null;
    function toast(msg) {
      const el = $("toast");
      el.textContent = msg;
      el.classList.remove("hidden");
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.add("hidden"), 3800);
    }

    async function api(path, opts = {}) {
      const res = await fetch(BASE + "/api" + path, {
        ...opts,
        headers: { "content-type": "application/json", ...(opts.headers || {}) },
        credentials: "same-origin",
      });
      if (res.status === 401) {
        $("app-view").classList.add("hidden");
        $("login-view").classList.remove("hidden");
        throw new Error("unauthorized");
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
      return data;
    }

    const GIB = 1073741824;
    function divisor() {
      return state.unitBase === 1000 ? 1e9 : GIB;
    }
    function fmtGb(bytes) {
      return (Number(bytes || 0) / divisor()).toFixed(2) + " GB";
    }
    function fmtQuotaGb(gb1024) {
      const n = Number(gb1024 || 0);
      if (state.unitBase === 1000) return ((n * GIB) / 1e9).toFixed(2) + " GB";
      return n + " GB";
    }
    function fmtGbAuto(bytes) {
      const val = Number(bytes || 0) / divisor();
      if (val < 1) return val.toFixed(3) + " GB";
      if (val < 10) return val.toFixed(2) + " GB";
      return val.toFixed(1) + " GB";
    }
    function fmtRate(mbps) {
      if (mbps === null || mbps === undefined) return "-";
      const n = Number(mbps);
      if (!Number.isFinite(n) || n <= 0) return "0 Kbps";
      if (n < 1) {
        const kbps = n * 1000;
        return (kbps < 0.1 ? kbps.toFixed(2) : kbps.toFixed(1)) + " Kbps";
      }
      return n.toFixed(2) + " Mbps";
    }
    function esc(s) {
      return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    function regionLabel(regionId) {
      const item = state.overview?.regions_catalog?.find((r) => r.id === regionId);
      return item ? item.nameZh : regionId;
    }

    function trafficStatus(acc, pool) {
      const status = acc.cdt?.[pool];
      const last = acc.last_valid_traffic?.[pool];
      if (status?.code === "ok" && last) return "更新 " + fmtTimestamp(last.time);
      const parts = [];
      if (status) {
        parts.push(CDT_STATUS[status.code] || status.code);
        if (status.referenceBytes !== null) parts.push("参考 " + fmtGb(status.referenceBytes));
      }
      if (last) parts.push("上次有效 " + fmtGb(last.bytes) + " · " + fmtTimestamp(last.time));
      return parts.join(" · ");
    }

    function renderOverview() {
      const ov = state.overview;
      if (!ov) return;
      $("btn-unit-toggle").textContent = state.unitBase === 1024 ? "进制: 1024 (阿里云)" : "进制: 1000 (十进制)";
      $("chart-unit-label").textContent = "GB · " + state.unitBase;
      $("poll-badge").textContent = "巡检: " + ov.settings.poll_interval_minutes + "m";
      $("set-interval").value = ov.settings.poll_interval_minutes;
      $("set-report-hour").value = ov.settings.daily_report_hour_utc8;
      const zone = ov.settings.display_time_zone || DEFAULT_TIME_ZONE;
      setTimeZone(zone);
      const preset = [DEFAULT_TIME_ZONE, "local", "UTC"].includes(zone);
      $("set-time-zone").value = preset ? zone : "custom";
      $("set-time-zone-custom").value = preset ? "" : zone;
      updateTimeZoneInput();
      $("set-retention-days").value = ov.settings.log_retention_days || 30;
      $("set-tg-cmd").checked = Boolean(ov.settings.tg_commands_enabled);
      $("set-admin-path").value = (ov.settings.admin_path || "").replace(/^\\/+/, "");
      $("set-admin-path").disabled = ov.settings.admin_path_locked;
      $("btn-gen-uuid").disabled = ov.settings.admin_path_locked;
      $("set-path-note").textContent = ov.settings.admin_path_locked
        ? "当前安全入口由环境变量 ADMIN_PATH 锁定，不可在网页端修改。"
        : "修改并保存后将立即切换到新入口路径。";

      const cat = ov.regions_catalog || [];
      $("regions-overseas").innerHTML = cat.filter((r) => r.pool === "overseas").map((r) => \`<span class="region-tag">\${esc(r.nameZh)} (<code>\${esc(r.id)}</code>)</span>\`).join("");
      $("regions-mainland").innerHTML = cat.filter((r) => r.pool === "mainland").map((r) => \`<span class="region-tag">\${esc(r.nameZh)} (<code>\${esc(r.id)}</code>)</span>\`).join("");

      const filterEl = $("inst-acc-filter");
      const prevFilter = state.instAccFilter;
      filterEl.innerHTML = '<option value="all">全部账号</option>' + ov.accounts.map((a) => \`<option value="\${esc(a.id)}">\${esc(a.name)}</option>\`).join("");
      filterEl.value = ov.accounts.some((a) => a.id === prevFilter) ? prevFilter : "all";
      state.instAccFilter = filterEl.value;

      const cards = [];
      const div = divisor();
      for (const acc of ov.accounts) {
        const finParts = [];
        if (acc.last_balance_text) finParts.push("余额: " + acc.last_balance_text);
        if (acc.enable_billing) finParts.push("本月税前: " + (acc.last_bill_text || "暂无"));
        const finLine = finParts.length ? \`<div class="muted" style="margin-top:4px;">\${esc(finParts.join(" · "))}</div>\` : "";

        if (acc.enable_overseas) {
          const osBytes = acc.overseas?.bytes ?? 0;
          const osPct = Math.min(100, (osBytes / (acc.overseas_quota_gb * GIB)) * 100);
          const osCls = osBytes >= acc.overseas_stop_gb * GIB ? "danger" : osBytes >= acc.overseas_warn_gb * GIB ? "warn" : "";
          const fc = acc.overseas_forecast ? \` · 预计月底 \${fmtGb(acc.overseas_forecast.projectedBytes)}\${acc.overseas_forecast.estimatedHitDay ? " (约" + acc.overseas_forecast.estimatedHitDay + "日达阈值)" : ""}\` : "";
          cards.push(\`
            <div class="card">
              <h3><span>\${esc(acc.name)} · 海外池</span><span class="badge">\${acc.site === "cn" ? "中国站" : "国际站"} · \${esc(acc.mode)}</span></h3>
              <div class="between"><strong>\${acc.overseas ? fmtGb(osBytes) : "本月暂无数据"} / \${fmtQuotaGb(acc.overseas_quota_gb)}</strong><span>\${acc.overseas ? osPct.toFixed(1) + "%" : "—"}</span></div>
              <div class="progress-wrap"><div class="progress-bar \${osCls}" style="width:\${osPct}%"></div></div>
              <div class="muted">预警 \${fmtQuotaGb(acc.overseas_warn_gb)} · 停机 \${fmtQuotaGb(acc.overseas_stop_gb)}\${esc(fc)}</div>
              <div class="muted">\${esc(trafficStatus(acc, "overseas"))}</div>
              \${finLine}
            </div>
          \`);
        }
        if (acc.enable_mainland) {
          const mlBytes = acc.mainland?.bytes ?? 0;
          const mlPct = Math.min(100, (mlBytes / (acc.mainland_quota_gb * GIB)) * 100);
          const mlCls = mlBytes >= acc.mainland_stop_gb * GIB ? "danger" : mlBytes >= acc.mainland_warn_gb * GIB ? "warn" : "";
          const fc = acc.mainland_forecast ? \` · 预计月底 \${fmtGb(acc.mainland_forecast.projectedBytes)}\` : "";
          cards.push(\`
            <div class="card">
              <h3><span>\${esc(acc.name)} · 内地池</span><span class="badge">\${acc.site === "cn" ? "中国站" : "国际站"} · \${esc(acc.mode)}</span></h3>
              <div class="between"><strong>\${acc.mainland ? fmtGb(mlBytes) : "本月暂无数据"} / \${fmtQuotaGb(acc.mainland_quota_gb)}</strong><span>\${acc.mainland ? mlPct.toFixed(1) + "%" : "—"}</span></div>
              <div class="progress-wrap"><div class="progress-bar \${mlCls}" style="width:\${mlPct}%"></div></div>
              <div class="muted">预警 \${fmtQuotaGb(acc.mainland_warn_gb)} · 停机 \${fmtQuotaGb(acc.mainland_stop_gb)}\${esc(fc)}</div>
              <div class="muted">\${esc(trafficStatus(acc, "mainland"))}</div>
              \${acc.enable_overseas ? "" : finLine}
            </div>
          \`);
        }
        if (!acc.enable_overseas && !acc.enable_mainland) {
          cards.push(\`<div class="card"><h3><span>\${esc(acc.name)}</span><span class="badge">未启用配额巡检</span></h3><div class="muted">可在账号管理编辑开启海外池或内地池巡检。</div>\${finLine}</div>\`);
        }
      }
      $("quota-cards").innerHTML = cards.length ? cards.join("") : '<div class="card muted">暂无账号，请前往“账号管理”添加阿里云 AK。</div>';

      renderChart(ov.history || []);

      const filteredInsts = ov.instances.filter((i) => state.instAccFilter === "all" || i.account_id === state.instAccFilter);
      const instRows = filteredInsts.map((i) => {
        const acc = ov.accounts.find((a) => a.id === i.account_id);
        const stCls = i.last_status === "Running" ? "ok" : i.last_status === "Stopped" ? "warn" : "";
        const stLabel = STATUS_ZH[i.last_status] || i.last_status || "未巡检";
        const polLabel = POLICY_ZH[i.stop_policy] || i.stop_policy;
        const ips = [];
        if (i.last_public_ip) ips.push("IPv4: " + esc(i.last_public_ip));
        if (i.last_public_ipv6) ips.push("IPv6: " + esc(i.last_public_ipv6));
        const ipHtml = ips.length ? ips.join("<br/>") : "-";
        const zhReg = regionLabel(i.region);
        return \`<tr>
          <td><strong title="原始名: \${esc(i.raw_name || i.name)}">\${esc(i.name)}</strong><div class="muted">\${esc(acc?.name || i.account_id)}</div></td>
          <td><span title="地域ID: \${esc(i.region)}" style="cursor:help;border-bottom:1px dashed var(--border);">\${esc(zhReg)}</span><div class="muted">\${esc(i.instance_id)}</div></td>
          <td><span class="badge \${stCls}">\${esc(stLabel)}</span><div class="muted" style="margin-top:2px;">\${ipHtml}</div></td>
          <td>\${fmtRate(i.last_rate_mbps)}</td>
          <td><span class="badge">\${esc(polLabel)}</span>\${i.spot_keepalive ? ' <span class="badge ok">保活</span>' : ''}</td>
          <td><span class="badge \${i.auto_resume_monthly ? "ok" : ""}">\${i.auto_resume_monthly ? "是" : "否"}</span></td>
          <td><div class="ops-stack">
            <div class="ops-row">
              <button class="sm secondary" onclick="editInst('\${i.id}')">编辑</button>
              <button class="sm secondary" onclick="instAct('\${i.id}','start')">开机</button>
              <button class="sm secondary" onclick="delInst('\${i.id}')">删</button>
            </div>
            <div class="ops-row">
              <button class="sm warn" onclick="instAct('\${i.id}','stop_keep_charging')">普通停机</button>
              <button class="sm danger" onclick="instAct('\${i.id}','stop_charging')">节省停机</button>
            </div>
          </div></td>
        </tr>\`;
      });
      $("inst-tbody").innerHTML = instRows.join("") || '<tr><td colspan="7" class="muted">暂无托管实例</td></tr>';

      $("acc-tbody").innerHTML = ov.accounts.map((a) => {
        const cap = a.capabilities;
        const capTags = cap ? [
          cap.cdt ? '<span class="badge ok">CDT</span>' : '<span class="badge danger">无CDT</span>',
          cap.ecs_read ? '<span class="badge ok">ECS</span>' : '<span class="badge danger">无ECS</span>',
          cap.ecs_power === true ? '<span class="badge ok">控机</span>' : cap.ecs_power === false ? '<span class="badge warn">只读</span>' : '',
          cap.cms ? '<span class="badge ok">云监控</span>' : '<span class="badge">无云监控</span>',
          cap.bss ? '<span class="badge ok">账单</span>' : '<span class="badge">无账单</span>',
        ].filter(Boolean).join(" ") : '<span class="muted">未探测</span>';
        const poolTags = [
          a.enable_overseas ? \`海外 \${a.overseas_quota_gb}/\${a.overseas_warn_gb}/\${a.overseas_stop_gb}G\` : "",
          a.enable_mainland ? \`内地 \${a.mainland_quota_gb}/\${a.mainland_warn_gb}/\${a.mainland_stop_gb}G\` : "",
        ].filter(Boolean).join("<br/>") || '<span class="badge warn">未启用巡检</span>';
        return \`<tr>
          <td><strong>\${esc(a.name)}</strong><div class="row" style="margin-top:4px;">\${capTags}</div></td>
          <td>\${a.site === "cn" ? "中国站" : "国际站"}</td>
          <td><code>\${esc(a.key_id_masked)}</code></td>
          <td><span class="badge">\${esc(a.mode)}</span></td>
          <td class="muted">\${poolTags}</td>
          <td><div class="ops-stack">
            <div class="ops-row">
              <button class="sm secondary" onclick="editAcc('\${a.id}')">编辑</button>
              <button class="sm secondary" onclick="probeAcc('\${a.id}')">检测权限</button>
              <button class="sm danger" onclick="delAcc('\${a.id}')">删除</button>
            </div>
            <div class="ops-row">
              <button class="sm" onclick="scanAcc('\${a.id}')">立即扫描实例</button>
            </div>
          </div></td>
        </tr>\`;
      }).join("") || '<tr><td colspan="6" class="muted">暂无账号</td></tr>';

      $("ch-tbody").innerHTML = ov.channels.map((c) => \`<tr>
        <td><strong>\${esc(c.name)}</strong></td>
        <td><code>\${esc(CH_TYPE_ZH[c.type] || c.type)}</code></td>
        <td class="muted"><code>\${esc(JSON.stringify(c.config_masked))}</code></td>
        <td><span class="badge \${c.enabled ? "ok" : ""}">\${c.enabled ? "启用" : "停用"}</span></td>
        <td><div class="row">
          <button class="sm secondary" onclick="editCh('\${c.id}')">编辑</button>
          <button class="sm secondary" onclick="toggleCh('\${c.id}', \${c.enabled ? 0 : 1})">\${c.enabled ? "停用" : "启用"}</button>
          <button class="sm" onclick="testCh('\${c.id}')">测试推送</button>
          \${c.type === "telegram" ? \`<button class="sm secondary" onclick="bindTgWebhook('\${c.id}')">启用TG指令</button>\` : ""}
          <button class="sm danger" onclick="delCh('\${c.id}')">删除</button>
        </div></td>
      </tr>\`).join("") || '<tr><td colspan="5" class="muted">暂无推送渠道</td></tr>';
    }

    function toggleSeries(key) {
      if (state.hiddenSeries.has(key)) state.hiddenSeries.delete(key);
      else state.hiddenSeries.add(key);
      renderChart(state.overview?.history || []);
    }

    function syncChartButtons() {
      document.querySelectorAll("#chart-range-group .seg-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.range === state.chartRange);
      });
      document.querySelectorAll("#chart-mode-group .seg-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.mode === state.chartMode);
      });
    }

    function niceAxisMax(rawVal) {
      const target = Math.max(0.01, Number(rawVal || 0) * 1.12);
      const exp = Math.floor(Math.log10(target));
      const base = Math.pow(10, exp);
      const norm = target / base;
      const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
      return step * base;
    }

    function fmtAxisVal(val) {
      if (val === 0) return "0G";
      if (val < 1) return Number(val.toFixed(3)) + "G";
      if (val < 10) return Number(val.toFixed(2)) + "G";
      return Number(val.toFixed(1)) + "G";
    }

    function fmtTickTime(ts, crossDay, range) {
      const minute = timeFormatters.minute.format(ts);
      return crossDay || range === "month" || range === "7d" ? fmtDate(ts).slice(5) + " " + minute : minute;
    }

    function fmtFullTime(ts) {
      return fmtDate(ts) + " " + timeFormatters.minute.format(ts);
    }

    function granLabel(ms) {
      const min = Math.round(Number(ms || 600000) / 60000);
      if (min >= 60) return Math.round(min / 60) + "小时粒度";
      return min + "分钟粒度";
    }

    function renderChart(history) {
      syncChartButtons();
      const box = $("chart-box");
      const meta = $("chart-meta");
      const legendEl = $("chart-legend");
      const granBadge = $("chart-gran-badge");
      if (granBadge) granBadge.textContent = granLabel(state.historyBucketMs);

      const list = history || [];
      if (list.length === 0) {
        meta.textContent = "";
        legendEl.innerHTML = "";
        box.innerHTML = '<div class="muted" style="padding:18px 0;">当前时间范围内暂无采样点，点击右上角「立即巡检」或切换时间范围查看。</div>';
        return;
      }

      const byKey = new Map();
      for (const row of list) {
        const k = row.account_id + ":" + row.pool;
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(row);
      }

      const colors = ["#60a5fa", "#10b981", "#f59e0b", "#ec4899", "#a78bfa", "#34d399"];
      const keys = [...byKey.keys()];
      const seriesLabels = new Map();
      legendEl.innerHTML = keys.map((k, idx) => {
        const [accId, pool] = k.split(":");
        const accName = state.overview?.accounts?.find((a) => a.id === accId)?.name || accId;
        const poolName = pool === "mainland" ? "内地池" : "海外池";
        const label = accName + "·" + poolName;
        seriesLabels.set(k, label);
        const color = colors[idx % colors.length];
        const offCls = state.hiddenSeries.has(k) ? "off" : "";
        return '<button type="button" class="legend-btn ' + offCls + '" onclick="toggleSeries(\\'' + esc(k) + '\\')"><span style="color:' + color + ';">●</span> ' + esc(label) + '</button>';
      }).join("");

      const visibleKeys = keys.filter((k) => !state.hiddenSeries.has(k));
      const visibleSeries = visibleKeys.flatMap((k) => byKey.get(k));
      if (visibleSeries.length === 0) {
        meta.textContent = "已隐藏全部曲线";
        box.innerHTML = '<div class="muted" style="padding:18px 0;">点击上方图例重新显示对应曲线。</div>';
        return;
      }

      const uniqueTimes = [...new Set(visibleSeries.map((s) => s.bucket_hour))].sort((a, b) => a - b);
      if (uniqueTimes.length < 2) {
        const pt = visibleSeries[0];
        meta.textContent = "当前 " + fmtGbAuto(pt.bytes);
        box.innerHTML = '<div class="muted" style="padding:18px 0;">当前范围仅记录到 1 个时间槽（' + esc(fmtFullTime(pt.bucket_hour)) + '，' + fmtGbAuto(pt.bytes) + '）。进入下一个采样周期后将自动绘制走势图。</div>';
        return;
      }

      const div = divisor();
      const isDelta = state.chartMode === "delta";
      const seriesComputed = [];
      let peakGb = 0;
      let totalDeltaBytes = 0;

      visibleKeys.forEach((k) => {
        const idx = keys.indexOf(k);
        const color = colors[idx % colors.length];
        const ptsList = [...byKey.get(k)].sort((a, b) => a.bucket_hour - b.bucket_hour);
        const ptMap = new Map();
        const enriched = ptsList.map((pt, i) => {
          const prev = i > 0 ? ptsList[i - 1] : null;
          const deltaBytes = prev && prev.cycle === pt.cycle ? Math.max(0, pt.bytes - prev.bytes) : 0;
          const valBytes = isDelta ? deltaBytes : pt.bytes;
          const valGb = valBytes / div;
          if (valGb > peakGb) peakGb = valGb;
          if (i > 0 && prev && prev.cycle === pt.cycle) totalDeltaBytes += deltaBytes;
          const item = { ...pt, deltaBytes, valBytes, valGb };
          ptMap.set(pt.bucket_hour, item);
          return item;
        });
        seriesComputed.push({ key: k, label: seriesLabels.get(k) || k, color, pts: enriched, ptMap });
      });

      const w = Math.max(520, Math.floor(box.clientWidth || 1000));
      const h = 225, padL = 56, padR = 24, padT = 16, padB = 30;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const minT = uniqueTimes[0];
      const maxT = uniqueTimes[uniqueTimes.length - 1];
      const spanT = Math.max(1, maxT - minT);
      const maxGb = niceAxisMax(peakGb);

      let defs = "";
      let grid = "";
      const ySteps = 4;
      for (let i = 0; i <= ySteps; i++) {
        const ratio = i / ySteps;
        const y = h - padB - ratio * plotH;
        const val = ratio * maxGb;
        grid += '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (w - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-width="1" ' + (i === 0 ? "" : 'stroke-dasharray="3 3" opacity="0.65"') + ' />';
        grid += '<text x="' + (padL - 8) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" fill="var(--muted)" font-size="11">' + fmtAxisVal(val) + '</text>';
      }

      const crossDay = maxT - minT > 20 * 3600_000 || fmtDate(minT) !== fmtDate(maxT);
      const xTickCount = Math.min(uniqueTimes.length, w < 660 ? 4 : 6);
      let xAxisLabels = "";
      for (let i = 0; i < xTickCount; i++) {
        const frac = xTickCount === 1 ? 0 : i / (xTickCount - 1);
        const ts = minT + frac * spanT;
        const x = padL + frac * plotW;
        const anchor = i === 0 ? "start" : i === xTickCount - 1 ? "end" : "middle";
        xAxisLabels += '<line x1="' + x.toFixed(1) + '" y1="' + (h - padB) + '" x2="' + x.toFixed(1) + '" y2="' + (h - padB + 4) + '" stroke="var(--border)" stroke-width="1" />';
        xAxisLabels += '<text x="' + x.toFixed(1) + '" y="' + (h - 8) + '" text-anchor="' + anchor + '" fill="var(--muted)" font-size="11">' + esc(fmtTickTime(ts, crossDay, state.chartRange)) + '</text>';
      }

      let shapes = "";
      if (isDelta) {
        const slotCount = Math.max(12, uniqueTimes.length);
        const groupW = Math.min(26, (plotW / slotCount) * 0.72);
        const barW = Math.max(2.5, groupW / Math.max(1, seriesComputed.length));
        seriesComputed.forEach((ser, sIdx) => {
          const offset = (sIdx - (seriesComputed.length - 1) / 2) * barW;
          for (const pt of ser.pts) {
            const cx = padL + ((pt.bucket_hour - minT) / spanT) * plotW + offset;
            const barH = (pt.valGb / maxGb) * plotH;
            if (barH <= 0.4) continue;
            const y = h - padB - barH;
            shapes += '<rect x="' + (cx - barW / 2).toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + Math.max(2, barW - 0.8).toFixed(1) + '" height="' + barH.toFixed(1) + '" rx="2" fill="' + ser.color + '" opacity="0.88" />';
          }
        });
        meta.textContent = "时段峰值 +" + fmtGbAuto(peakGb * div) + " · 累计增量 +" + fmtGbAuto(totalDeltaBytes);
      } else {
        const useArea = seriesComputed.length <= 3;
        seriesComputed.forEach((ser, sIdx) => {
          const coords = ser.pts.map((pt) => {
            const x = padL + ((pt.bucket_hour - minT) / spanT) * plotW;
            const y = h - padB - (pt.valGb / maxGb) * plotH;
            return { x, y, pt };
          });
          if (useArea && coords.length >= 2) {
            const gid = "grad-s-" + sIdx;
            defs += '<linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + ser.color + '" stop-opacity="0.22" /><stop offset="100%" stop-color="' + ser.color + '" stop-opacity="0.01" /></linearGradient>';
            const first = coords[0];
            const last = coords[coords.length - 1];
            const areaPts = first.x.toFixed(1) + "," + (h - padB) + " " + coords.map((c) => c.x.toFixed(1) + "," + c.y.toFixed(1)).join(" ") + " " + last.x.toFixed(1) + "," + (h - padB);
            shapes += '<polygon fill="url(#' + gid + ')" points="' + areaPts + '" />';
          }
          if (coords.length >= 2) {
            shapes += '<polyline fill="none" stroke="' + ser.color + '" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="' + coords.map((c) => c.x.toFixed(1) + "," + c.y.toFixed(1)).join(" ") + '" />';
          }
          if (coords.length <= 24) {
            for (const c of coords) {
              shapes += '<circle cx="' + c.x.toFixed(1) + '" cy="' + c.y.toFixed(1) + '" r="2.6" fill="' + ser.color + '" stroke="var(--card)" stroke-width="1.2" />';
            }
          }
        });
        meta.textContent = "峰值 " + fmtGbAuto(peakGb * div);
      }

      const hoverDotsHtml = seriesComputed.map((ser, idx) => '<circle id="ch-dot-' + idx + '" r="4.5" fill="var(--card)" stroke="' + ser.color + '" stroke-width="2.2" style="display:none;" />').join("");

      box.innerHTML = '<svg class="chart" id="chart-svg" viewBox="0 0 ' + w + ' ' + h + '">' +
        (defs ? '<defs>' + defs + '</defs>' : '') +
        '<line x1="' + padL + '" y1="' + padT + '" x2="' + padL + '" y2="' + (h - padB) + '" stroke="var(--border)" stroke-width="1" />' +
        grid + xAxisLabels + shapes +
        '<g id="chart-hover-layer" style="display:none;">' +
        '<line id="chart-crosshair" x1="0" y1="' + padT + '" x2="0" y2="' + (h - padB) + '" stroke="var(--muted)" stroke-width="1" stroke-dasharray="3 3" opacity="0.85" />' +
        hoverDotsHtml +
        '</g>' +
        '<rect id="chart-hit" x="' + padL + '" y="' + padT + '" width="' + plotW + '" height="' + plotH + '" fill="transparent" style="cursor:crosshair;" />' +
        '</svg>' +
        '<div id="chart-tooltip" class="chart-tooltip hidden"></div>';

      const svgEl = $("chart-svg");
      const hitEl = $("chart-hit");
      const hoverLayer = $("chart-hover-layer");
      const crosshair = $("chart-crosshair");
      const tooltipEl = $("chart-tooltip");

      const showAtClientX = (clientX) => {
        const rect = svgEl.getBoundingClientRect();
        if (!rect.width) return;
        const svgX = ((clientX - rect.left) / rect.width) * w;
        const clampedX = Math.max(padL, Math.min(w - padR, svgX));
        const targetTs = minT + ((clampedX - padL) / plotW) * spanT;

        let nearestT = uniqueTimes[0];
        let bestDist = Math.abs(targetTs - nearestT);
        for (let i = 1; i < uniqueTimes.length; i++) {
          const d = Math.abs(targetTs - uniqueTimes[i]);
          if (d < bestDist) {
            bestDist = d;
            nearestT = uniqueTimes[i];
          }
        }

        const snapX = padL + ((nearestT - minT) / spanT) * plotW;
        crosshair.setAttribute("x1", snapX.toFixed(1));
        crosshair.setAttribute("x2", snapX.toFixed(1));
        hoverLayer.style.display = "block";

        let rowsHtml = "";
        seriesComputed.forEach((ser, idx) => {
          const dot = $("ch-dot-" + idx);
          const pt = ser.ptMap.get(nearestT);
          if (!pt) {
            if (dot) dot.style.display = "none";
            return;
          }
          const y = h - padB - (pt.valGb / maxGb) * plotH;
          if (dot) {
            dot.setAttribute("cx", snapX.toFixed(1));
            dot.setAttribute("cy", y.toFixed(1));
            dot.style.display = "block";
          }
          const deltaStr = pt.deltaBytes > 0 ? " (+" + fmtGbAuto(pt.deltaBytes) + ")" : "";
          const mainVal = isDelta ? "+" + fmtGbAuto(pt.deltaBytes) : fmtGbAuto(pt.bytes);
          rowsHtml += '<div class="chart-tooltip-row"><span><span style="color:' + ser.color + ';">●</span> ' + esc(ser.label) + '</span><strong>' + esc(mainVal) + '<span class="muted">' + esc(isDelta ? "" : deltaStr) + '</span></strong></div>';
        });

        tooltipEl.innerHTML = '<div class="chart-tooltip-time">' + esc(fmtFullTime(nearestT)) + '</div>' + (rowsHtml || '<div class="muted">该时间槽无数据</div>');
        tooltipEl.classList.remove("hidden");
        const pxX = (snapX / w) * rect.width;
        const tipW = tooltipEl.offsetWidth || 185;
        const left = pxX + 14 + tipW > rect.width ? Math.max(6, pxX - tipW - 14) : pxX + 14;
        tooltipEl.style.left = Math.round(left) + "px";
      };

      const hideHover = () => {
        hoverLayer.style.display = "none";
        tooltipEl.classList.add("hidden");
      };
      hitEl.addEventListener("mousemove", (ev) => showAtClientX(ev.clientX));
      hitEl.addEventListener("touchmove", (ev) => {
        if (ev.touches && ev.touches[0]) showAtClientX(ev.touches[0].clientX);
      }, { passive: true });
      hitEl.addEventListener("mouseleave", hideHover);
      hitEl.addEventListener("touchend", hideHover);
    }

    async function switchChartRange(range) {
      state.chartRange = range;
      localStorage.setItem("cdt_chart_range", range);
      syncChartButtons();
      try {
        const res = await api("/history?range=" + encodeURIComponent(range));
        if (state.overview) {
          state.overview.history = res.history || [];
        }
        state.historyBucketMs = res.history_bucket_ms || 600000;
        renderChart(state.overview?.history || []);
      } catch (e) { toast("加载趋势失败: " + e.message); }
    }

    function switchChartMode(mode) {
      state.chartMode = mode;
      localStorage.setItem("cdt_chart_mode", mode);
      renderChart(state.overview?.history || []);
    }

    async function loadLogs(page = state.logPage) {
      const request = ++state.logRequest;
      const params = new URLSearchParams({ tab: state.logTab, page, q: state.logQuery });
      const box = $("logs-content");
      box.setAttribute("aria-busy", "true");
      try {
        const res = await api("/logs?" + params);
        if (request !== state.logRequest) return;
        state.logResult = res;
        renderLogs();
      } catch (err) {
        if (request === state.logRequest) {
          state.logResult = null;
          box.textContent = "日志加载失败：" + err.message;
          $("log-page-info").textContent = "";
          for (const id of ["log-first", "log-prev", "log-next", "log-last", "log-go", "log-page-number"]) $(id).disabled = true;
        }
      } finally {
        if (request === state.logRequest) box.setAttribute("aria-busy", "false");
      }
    }

    function renderLogs() {
      const res = state.logResult;
      if (!res || res.tab !== state.logTab) return;
      state.logPage = res.page || 1;
      state.logTotalPages = res.totalPages || 1;
      $("log-page-info").textContent = "第 " + state.logPage + " / " + state.logTotalPages + " 页（共 " + (res.total || 0) + " 条）";
      $("log-first").disabled = $("log-prev").disabled = state.logPage <= 1;
      $("log-last").disabled = $("log-next").disabled = state.logPage >= state.logTotalPages;
      $("log-page-number").max = state.logTotalPages;
      $("log-page-number").value = state.logPage;
      $("log-page-number").disabled = $("log-go").disabled = state.logTotalPages <= 1;

      const box = $("logs-content");
      const items = res.items || [];
      if (items.length === 0) {
        box.textContent = state.logQuery ? "没有匹配的日志" : "当前分类暂无记录";
        return;
      }
      if (state.logTab === "runs") {
        box.innerHTML = items.map((r) => {
          const outcome = r.outcome || (r.finished === null && Date.now() - r.started >= 900000 ? "未记录结束" : "running");
          return \`<div style="padding:9px 0;border-bottom:1px solid var(--border);">
            <div class="between">
              <span><span class="badge \${r.outcome === "complete" ? "ok" : "warn"}">\${esc(outcome)}</span> <strong>\${esc(r.mode || "cron")}</strong> · \${esc(fmtTimestamp(r.started))}</span>
              <span class="muted">\${r.duration_ms !== null ? r.duration_ms + " ms" : "-"}</span>
            </div>
            <div class="muted" style="margin-top:4px;">\${esc(r.summary || r.slot)}</div>
          </div>\`;
        }).join("");
      } else if (state.logTab === "events") {
        box.innerHTML = items.map((e) => \`<div style="padding:9px 0;border-bottom:1px solid var(--border);">
          <div class="between"><strong>\${esc(e.title)}</strong><span class="muted">\${esc(fmtTimestamp(e.created_at))}</span></div>
          <div class="muted" style="white-space:pre-wrap;margin-top:4px;">\${esc(e.message)}</div>
        </div>\`).join("");
      } else {
        box.innerHTML = items.map((a) => \`<div style="padding:9px 0;border-bottom:1px solid var(--border);">
          <div class="between"><span><code>\${esc(a.action)}</code> · <strong>\${esc(a.target)}</strong></span><span class="muted">\${esc(fmtTimestamp(a.created_at))}</span></div>
          <div class="muted" style="margin-top:4px;">\${esc(a.actor)} · \${esc(a.detail)}</div>
        </div>\`).join("");
      }
    }

    async function loadAll() {
      const [ov] = await Promise.all([api("/overview?range=" + encodeURIComponent(state.chartRange)), loadLogs()]);
      state.overview = ov;
      if (ov.history_bucket_ms) state.historyBucketMs = ov.history_bucket_ms;
      renderOverview();
      renderLogs();
    }

    function openDangerConfirm(opts) {
      openModal(\`
        <h3 style="color:var(--danger);">⚠️ \${esc(opts.title)}</h3>
        <p style="font-size:13px;margin:8px 0 12px;">\${esc(opts.desc)}</p>
        <label>请输入 <code>\${esc(opts.expectedText)}</code> 以二次确认操作：</label>
        <input id="danger-input" type="text" placeholder="\${esc(opts.expectedText)}" autocomplete="off" />
        <div id="danger-err" class="muted" style="color:var(--danger);margin-top:6px;"></div>
        <div class="row" style="margin-top:14px;justify-content:flex-end;">
          <button type="button" class="secondary" onclick="closeModal()">取消</button>
          <button type="button" class="danger" id="danger-confirm-btn">\${esc(opts.btnText || "确认执行")}</button>
        </div>
      \`);
      $("danger-input").focus();
      $("danger-confirm-btn").onclick = async () => {
        if ($("danger-input").value.trim() !== opts.expectedText) {
          $("danger-err").textContent = "输入不匹配，请准确输入 " + opts.expectedText;
          return;
        }
        closeModal();
        await opts.onConfirm();
      };
    }

    async function runInstAct(id, action) {
      try {
        await api("/instances/" + encodeURIComponent(id) + "/action", { method: "POST", body: JSON.stringify({ action }) });
        toast("操作已提交: " + action);
        await loadAll();
      } catch (e) { toast("操作失败: " + e.message); }
    }

    async function instAct(id, action) {
      const inst = state.overview?.instances?.find((i) => i.id === id);
      const acc = state.overview?.accounts?.find((a) => a.id === inst?.account_id);
      const tail = (inst?.instance_id || "CONFIRM").slice(-4);
      if (action === "start") {
        const sample = inst?.pool === "mainland" ? acc?.mainland : acc?.overseas;
        const stopGb = inst?.pool === "mainland" ? acc?.mainland_stop_gb : acc?.overseas_stop_gb;
        if (!sample || !stopGb || sample.bytes < stopGb * GIB) {
          await runInstAct(id, action);
          return;
        }
        openDangerConfirm({
          title: "高危操作：超额后强行开机",
          desc: "当前流量已达 " + fmtGb(sample.bytes) + "（已达/超过停机阈值 " + fmtQuotaGb(stopGb) + "），强行开机将产生额外按量流量费用！",
          expectedText: tail,
          btnText: "确认强行开机",
          onConfirm: () => runInstAct(id, action),
        });
        return;
      }
      const labels = {
        stop_keep_charging: "普通停机 (KeepCharging，继续收计算费)",
        stop_charging: "节省停机 (StopCharging，释放计算资源/公网IP，抢占实例可能重启失败)",
      };
      openDangerConfirm({
        title: "高危操作二次确认",
        desc: "即将对实例 " + (inst?.name || id) + " (" + (inst?.instance_id || "") + ") 执行：" + (labels[action] || action),
        expectedText: tail,
        btnText: "确认执行",
        onConfirm: () => runInstAct(id, action),
      });
    }

    async function delInst(id) {
      openDangerConfirm({
        title: "删除实例监控",
        desc: "确认移除该实例的监控配置？",
        expectedText: "DELETE",
        btnText: "确认删除",
        onConfirm: async () => {
          await api("/instances/" + encodeURIComponent(id), { method: "DELETE" });
          toast("实例已移除");
          await loadAll();
        },
      });
    }

    async function delAcc(id) {
      openDangerConfirm({
        title: "删除账号及其所有实例",
        desc: "删除后该账号及关联实例的所有配置与监控状态将被清除。",
        expectedText: "DELETE",
        btnText: "确认删除",
        onConfirm: async () => {
          await api("/accounts/" + encodeURIComponent(id), { method: "DELETE" });
          toast("账号已删除");
          await loadAll();
        },
      });
    }

    function ramPolicyBuilderHtml() {
      return \`
        <details style="margin:10px 0;background:var(--card2);padding:10px;border-radius:8px;border:1px solid var(--border);">
          <summary style="cursor:pointer;font-weight:600;font-size:13px;">🔐 RAM 单条最小权限策略生成器（按需勾选，一键复制）</summary>
          <div class="muted" style="margin-top:6px;">
            步骤：阿里云 RAM 控制台 → 权限策略 → 创建权限策略（脚本编辑）→ 粘贴下方 JSON → 授权给专用子账号。
          </div>
          <div style="margin-top:8px;">
            <label class="inline"><input type="checkbox" checked disabled /> 核心监控（必选：CDT流量 + 实例读取）</label>
            <label class="inline"><input type="checkbox" class="ram-opt" value="regions" checked onchange="refreshRamJson()" /> 全地域自动同步</label>
            <label class="inline"><input type="checkbox" class="ram-opt" value="power" checked onchange="refreshRamJson()" /> 开关机止损与保活</label>
            <label class="inline"><input type="checkbox" class="ram-opt" value="cms" checked onchange="refreshRamJson()" /> 云监控(速率/抢占预警)</label>
            <label class="inline"><input type="checkbox" class="ram-opt" value="bss" checked onchange="refreshRamJson()" /> 费用中心(余额/账单)</label>
          </div>
          <pre id="ram-json-preview" class="policy-box"></pre>
          <button type="button" class="sm secondary" onclick="copyRamJson()">一键复制策略 JSON</button>
        </details>
      \`;
    }

    function refreshRamJson() {
      const box = $("ram-json-preview");
      if (!box) return;
      const actions = ["cdt:ListCdtInternetTraffic", "ecs:DescribeInstances"];
      document.querySelectorAll(".ram-opt:checked").forEach((el) => {
        if (el.value === "regions") actions.push("ecs:DescribeRegions");
        if (el.value === "power") actions.push("ecs:StopInstance", "ecs:StartInstance", "ecs:RebootInstance");
        if (el.value === "cms") actions.push("cms:QueryMetricList", "cms:DescribeMetricList", "cms:DescribeSystemEventAttribute");
        if (el.value === "bss") actions.push("bss:DescribeAcccount", "bss:DescribeBillList");
      });
      box.textContent = JSON.stringify({ Version: "1", Statement: [{ Effect: "Allow", Action: actions, Resource: "*" }] }, null, 2);
    }

    async function copyRamJson() {
      const txt = $("ram-json-preview")?.textContent || "";
      try {
        await navigator.clipboard.writeText(txt);
        toast("已复制 RAM 最小权限策略 JSON");
      } catch {
        toast("请手动全选复制上方 JSON");
      }
    }

    function showProbeSummary(title, data) {
      const cap = data.capabilities || {};
      const lines = [
        (cap.cdt ? "✅" : "❌") + " CDT 流量查询",
        (cap.regions ? "✅" : "⚠️") + " 官方地域列表" + (cap.regions ? "" : "（回退内置词典）"),
        (cap.ecs_read ? "✅" : "❌") + " ECS 实例读取",
        (cap.ecs_power === true ? "✅" : cap.ecs_power === false ? "⚠️" : "ℹ️") + " 开关机控制" + (cap.ecs_power === false ? "（无权限，已锁定 readonly）" : cap.ecs_power === null ? "（暂无实例跳过预检）" : ""),
        (cap.cms ? "✅" : "⚠️") + " 云监控速率/抢占" + (cap.cms ? "" : "（无权限，已自动关闭）"),
        (cap.bss ? "✅" : "⚠️") + " 费用余额与账单" + (cap.bss ? "" : "（无权限，已自动关闭）"),
      ];
      if (data.discoveredCount) lines.push("🔍 自动发现并纳管 " + data.discoveredCount + " 台实例");
      openModal(\`
        <h3>\${esc(title)}</h3>
        <div style="white-space:pre-line;font-size:13px;background:var(--card2);padding:12px;border-radius:8px;border:1px solid var(--border);">\${esc(lines.join("\\n"))}</div>
        \${data.warnings?.length ? '<div class="muted" style="margin-top:8px;">提示：' + esc(data.warnings.join("；")) + '</div>' : ''}
        <div class="row" style="margin-top:14px;justify-content:flex-end;">
          <button type="button" onclick="closeModal()">知道了</button>
        </div>
      \`);
    }

    function showLoadingModal(title, desc) {
      openModal(\`
        <h3>\${esc(title)}</h3>
        <div class="loading-stage">
          <span class="spinner" style="width:20px;height:20px;color:var(--accent2);margin-right:0;flex-shrink:0;"></span>
          <span>\${esc(desc)}</span>
        </div>
      \`);
    }

    async function probeAcc(id) {
      showLoadingModal("正在检测账号权限", "正在零副作用并发检测 CDT 流量、官方地域、ECS 实例、开关机 (DryRun)、云监控与费用中心权限，请稍候...");
      try {
        const res = await api("/accounts/" + encodeURIComponent(id) + "/probe", { method: "POST" });
        await loadAll();
        showProbeSummary("权限探测与功能联动结果", res);
      } catch (e) {
        closeModal();
        toast("探测失败: " + e.message);
      }
    }

    async function scanAcc(id) {
      showLoadingModal("正在扫描官方地域实例", "正在查询该账号在全量官方地域下的 ECS 实例，请稍候...");
      try {
        const res = await api("/accounts/" + encodeURIComponent(id) + "/discover", { method: "POST", body: JSON.stringify({}) });
        closeModal();
        const warnPart = res.errors?.length ? "（部分地域跳过: " + res.errors.length + " 个）" : "";
        toast("扫描完成，发现 " + (res.discovered?.length || 0) + " 台实例" + warnPart);
        await loadAll();
      } catch (e) {
        closeModal();
        toast("扫描失败: " + e.message);
      }
    }

    function editAcc(id) {
      const a = state.overview?.accounts?.find((x) => x.id === id);
      if (!a) return;
      openModal(\`
        <h3>编辑阿里云账号</h3>
        <form id="f-acc-edit">
          <input type="hidden" name="record_id" value="\${esc(a.id)}" />
          <label>账号名称</label><input name="name" value="\${esc(a.name)}" required />
          <label>站点类型</label><select name="site"><option value="intl" \${a.site === "intl" ? "selected" : ""}>国际站 (alibabacloud.com)</option><option value="cn" \${a.site === "cn" ? "selected" : ""}>中国站 (aliyun.com)</option></select>
          <label>运行模式</label><select name="mode">
            <option value="simulate" \${a.mode === "simulate" ? "selected" : ""}>simulate (模拟止损，只告警不关机)</option>
            <option value="stop" \${a.mode === "stop" ? "selected" : ""}>stop (正式生效，达阈值自动停机)</option>
            <option value="readonly" \${a.mode === "readonly" ? "selected" : ""}>readonly (只读预警，不触发停机逻辑)</option>
            <option value="paused" \${a.mode === "paused" ? "selected" : ""}>paused (暂停自动巡检)</option>
          </select>
          <div style="margin-top:8px;">
            <label class="inline"><input type="checkbox" name="enable_overseas" \${a.enable_overseas ? "checked" : ""} /> 启用海外池巡检</label>
            <label class="inline"><input type="checkbox" name="enable_mainland" \${a.enable_mainland ? "checked" : ""} /> 启用内地池巡检</label>
            <label class="inline"><input type="checkbox" name="enable_cloudmonitor" \${a.enable_cloudmonitor ? "checked" : ""} /> 云监控速率/抢占</label>
            <label class="inline"><input type="checkbox" name="enable_billing" \${a.enable_billing ? "checked" : ""} /> 费用余额采集</label>
          </div>
          <label>更新 AccessKey ID（留空不改）</label><input name="key_id" placeholder="\${esc(a.key_id_masked)}" />
          <label>更新 AccessKey Secret（留空不改）</label><input name="key_secret" type="password" placeholder="留空保持不变" />
          <div class="row">
            <div style="flex:1"><label>海外配额(GB)</label><input name="overseas_quota_gb" type="number" value="\${a.overseas_quota_gb}" /></div>
            <div style="flex:1"><label>海外预警(GB)</label><input name="overseas_warn_gb" type="number" value="\${a.overseas_warn_gb}" /></div>
            <div style="flex:1"><label>海外停机(GB)</label><input name="overseas_stop_gb" type="number" value="\${a.overseas_stop_gb}" /></div>
          </div>
          <div class="row">
            <div style="flex:1"><label>内地配额(GB)</label><input name="mainland_quota_gb" type="number" value="\${a.mainland_quota_gb}" /></div>
            <div style="flex:1"><label>内地预警(GB)</label><input name="mainland_warn_gb" type="number" value="\${a.mainland_warn_gb}" /></div>
            <div style="flex:1"><label>内地停机(GB)</label><input name="mainland_stop_gb" type="number" value="\${a.mainland_stop_gb}" /></div>
          </div>
          <div class="row" style="margin-top:14px;justify-content:flex-end;">
            <button type="button" class="secondary" onclick="closeModal()">取消</button>
            <button type="submit">保存修改</button>
          </div>
        </form>
      \`);
    }

    function editInst(id) {
      const i = state.overview?.instances?.find((x) => x.id === id);
      if (!i) return;
      openModal(\`
        <h3>编辑实例策略 (\${esc(i.instance_id)})</h3>
        <form id="f-inst-edit">
          <input type="hidden" name="record_id" value="\${esc(i.id)}" />
          <label>实例备注名</label><input name="name" value="\${esc(i.name)}" required />
          <label>达阈值动作</label><select name="stop_policy">
            <option value="stop_keep_charging" \${i.stop_policy === "stop_keep_charging" ? "selected" : ""}>普通停机 (KeepCharging)</option>
            <option value="stop_charging" \${i.stop_policy === "stop_charging" ? "selected" : ""}>节省停机 (StopCharging)</option>
            <option value="alert_only" \${i.stop_policy === "alert_only" ? "selected" : ""}>仅告警不关机 (alert_only)</option>
          </select>
          <label>公网出向突增告警速率 (Mbps)</label><input name="rate_warn_mbps" type="number" value="\${i.rate_warn_mbps}" />
          <div class="row">
            <div style="flex:1"><label>定时关机小时 (UTC+8, 留空禁用)</label><input name="schedule_stop_hour" type="number" min="0" max="23" value="\${i.schedule_stop_hour ?? ""}" /></div>
            <div style="flex:1"><label>定时开机小时 (UTC+8, 留空禁用)</label><input name="schedule_start_hour" type="number" min="0" max="23" value="\${i.schedule_start_hour ?? ""}" /></div>
          </div>
          <div style="margin-top:8px;">
            <label class="inline"><input type="checkbox" name="auto_resume_monthly" \${i.auto_resume_monthly ? "checked" : ""} /> 次月 1 日流量清零后自动开机</label>
            <label class="inline"><input type="checkbox" name="spot_keepalive" \${i.spot_keepalive ? "checked" : ""} /> 抢占式实例意外停机保活</label>
          </div>
          <div class="row" style="margin-top:14px;justify-content:flex-end;">
            <button type="button" class="secondary" onclick="closeModal()">取消</button>
            <button type="submit">保存修改</button>
          </div>
        </form>
      \`);
    }

    async function testCh(id) {
      try {
        await api("/channels/" + encodeURIComponent(id) + "/test", { method: "POST" });
        toast("测试消息已发送");
      } catch (e) { toast("测试失败: " + e.message); }
    }

    async function toggleCh(id, enabled) {
      try {
        await api("/channels/" + encodeURIComponent(id), { method: "PUT", body: JSON.stringify({ enabled }) });
        toast(enabled ? "渠道已启用" : "渠道已停用");
        await loadAll();
      } catch (e) { toast("切换失败: " + e.message); }
    }

    function editCh(id) {
      const c = state.overview?.channels?.find((x) => x.id === id);
      if (!c) return;
      openModal(\`
        <h3>编辑推送渠道 (\${esc(CH_TYPE_ZH[c.type] || c.type)})</h3>
        <form id="f-ch-edit">
          <input type="hidden" name="record_id" value="\${esc(c.id)}" />
          <input type="hidden" name="type" value="\${esc(c.type)}" />
          <label>渠道名称</label><input name="name" value="\${esc(c.name)}" required />
          <div id="ch-edit-fields"></div>
          <p class="muted">提示：密钥类字段留空则保持原有值不变。</p>
          <div class="row" style="margin-top:14px;justify-content:flex-end;">
            <button type="button" class="secondary" onclick="closeModal()">取消</button>
            <button type="submit">保存修改</button>
          </div>
        </form>
      \`);
      renderChFields($("ch-edit-fields"), c.type, c.config_masked || {}, true);
    }

    async function bindTgWebhook(id) {
      try {
        const res = await api("/telegram/webhook", { method: "POST", body: JSON.stringify({ channel_id: id }) });
        toast("已启用 TG 双向指令 Webhook: " + res.webhookUrl);
        await loadAll();
      } catch (e) { toast("绑定失败: " + e.message); }
    }

    async function delCh(id) {
      openDangerConfirm({
        title: "删除推送渠道",
        desc: "确认删除该通知渠道？删除后将不再向此渠道推送告警。",
        expectedText: "DELETE",
        btnText: "确认删除",
        onConfirm: async () => {
          await api("/channels/" + encodeURIComponent(id), { method: "DELETE" });
          toast("渠道已删除");
          await loadAll();
        },
      });
    }

    function openModal(html) {
      $("modal-body").innerHTML = html;
      $("modal-bg").classList.remove("hidden");
    }
    function closeModal() { $("modal-bg").classList.add("hidden"); }
    $("modal-bg").addEventListener("click", (e) => { if (e.target === $("modal-bg")) closeModal(); });

    $("btn-add-acc").onclick = () => {
      openModal(\`
        <h3>添加阿里云账号</h3>
        \${ramPolicyBuilderHtml()}
        <form id="f-acc">
          <label>账号名称（可选，留空自动命名为 账号1、账号2...）</label><input name="name" placeholder="留空自动命名" />
          <label>站点类型</label><select name="site"><option value="intl">国际站 (alibabacloud.com)</option><option value="cn">中国站 (aliyun.com)</option></select>
          <label>AccessKey ID</label><input name="key_id" required />
          <label>AccessKey Secret</label><input name="key_secret" type="password" required />
          <label>运行模式</label><select name="mode"><option value="simulate">simulate (模拟止损)</option><option value="stop">stop (自动停机)</option><option value="readonly">readonly (只读预警)</option><option value="paused">paused (暂停)</option></select>
          <div style="margin-top:8px;">
            <label class="inline"><input type="checkbox" name="enable_overseas" checked /> 启用海外池巡检</label>
            <label class="inline"><input type="checkbox" name="enable_mainland" /> 启用内地池巡检</label>
            <div class="muted">若两个都不选，该账号默认不执行配额巡检。</div>
          </div>
          <div class="row">
            <div style="flex:1"><label>海外配额(GB)</label><input name="overseas_quota_gb" type="number" value="200" /></div>
            <div style="flex:1"><label>海外预警(GB)</label><input name="overseas_warn_gb" type="number" value="160" /></div>
            <div style="flex:1"><label>海外停机(GB)</label><input name="overseas_stop_gb" type="number" value="180" /></div>
          </div>
          <div class="row">
            <div style="flex:1"><label>内地配额(GB)</label><input name="mainland_quota_gb" type="number" value="20" /></div>
            <div style="flex:1"><label>内地预警(GB)</label><input name="mainland_warn_gb" type="number" value="16" /></div>
            <div style="flex:1"><label>内地停机(GB)</label><input name="mainland_stop_gb" type="number" value="18" /></div>
          </div>
          <div id="acc-probe-hint" class="loading-stage hidden" style="margin-top:12px;">
            <span class="spinner" style="width:18px;height:18px;color:var(--accent2);margin-right:0;flex-shrink:0;"></span>
            <span>正在连接阿里云零副作用探测各项权限并自动发现实例，请稍候...</span>
          </div>
          <div class="row" style="margin-top:14px;justify-content:flex-end;">
            <button type="button" class="secondary" onclick="closeModal()">取消</button>
            <button type="submit" id="btn-acc-submit">保存并检测权限</button>
          </div>
        </form>
      \`);
      refreshRamJson();
    };

    $("btn-add-inst").onclick = () => {
      const opts = (state.overview?.accounts || []).map((a) => \`<option value="\${esc(a.id)}">\${esc(a.name)}</option>\`).join("");
      openModal(\`
        <h3>添加托管 ECS 实例</h3>
        <form id="f-inst">
          <label>所属账号</label><select name="account_id" required>\${opts}</select>
          <label>地域 Region</label><input name="region" placeholder="ap-northeast-1" required />
          <label>实例 ID</label><input name="instance_id" placeholder="i-..." required />
          <label>实例备注名（留空自动命名）</label><input name="name" placeholder="留空自动命名为 账号N丨实例M" />
          <label>达阈值动作</label><select name="stop_policy"><option value="stop_keep_charging">普通停机 (KeepCharging)</option><option value="stop_charging">节省停机 (StopCharging)</option><option value="alert_only">仅告警不关机 (alert_only)</option></select>
          <div style="margin-top:8px;">
            <label class="inline"><input type="checkbox" name="auto_resume_monthly" /> 次月 1 日流量清零后自动开机</label>
            <label class="inline"><input type="checkbox" name="spot_keepalive" /> 抢占式实例意外停机保活</label>
          </div>
          <div class="row" style="margin-top:14px;justify-content:flex-end;">
            <button type="button" class="secondary" onclick="closeModal()">取消</button>
            <button type="submit">保存实例</button>
          </div>
        </form>
      \`);
    };

    function renderChFields(box, t, existing = {}, isEdit = false) {
      if (!box) return;
      const req = isEdit ? "" : "required";
      if (t === "telegram") {
        box.innerHTML = \`<label>Bot Token</label><input name="bot_token" placeholder="\${esc(existing.bot_token_masked || "")}" \${req} /><label>Chat ID</label><input name="chat_id" value="\${esc(existing.chat_id || "")}" required /><label>API Base (可选反代)</label><input name="api_base" value="\${esc(existing.api_base || "https://api.telegram.org")}" />\`;
      } else if (t === "dingtalk_webhook" || t === "feishu") {
        box.innerHTML = \`<label>Webhook URL</label><input name="webhook" placeholder="\${esc(existing.webhook_masked || "")}" \${req} /><label>加签 Secret (可选)</label><input name="secret" placeholder="\${existing.has_secret ? "留空保持原密钥" : ""}" />\`;
      } else if (t === "bark") {
        box.innerHTML = \`<label>Bark Server URL</label><input name="server_url" value="\${esc(existing.server_url || "https://api.day.app")}" required /><label>Device Key</label><input name="device_key" placeholder="\${esc(existing.device_key_masked || "")}" \${req} />\`;
      } else {
        box.innerHTML = \`<label>Webhook URL</label><input name="url" placeholder="\${esc(existing.url_masked || "")}" \${req} />\`;
      }
    }

    $("btn-add-ch").onclick = () => {
      openModal(\`
        <h3>添加消息推送渠道</h3>
        <form id="f-ch">
          <label>渠道名称（可选，留空自动命名为 类型丨配置N）</label><input name="name" placeholder="留空自动命名" />
          <label>渠道类型</label>
          <select name="type" id="ch-type-sel" onchange="toggleChFields()">
            <option value="telegram">Telegram Bot</option>
            <option value="dingtalk_webhook">钉钉 Webhook</option>
            <option value="feishu">飞书 Webhook</option>
            <option value="bark">Bark (iOS)</option>
            <option value="webhook">通用 Webhook</option>
          </select>
          <div id="ch-fields"></div>
          <div class="row" style="margin-top:14px;justify-content:flex-end;">
            <button type="button" class="secondary" onclick="closeModal()">取消</button>
            <button type="submit">保存渠道</button>
          </div>
        </form>
      \`);
      toggleChFields();
    };

    function toggleChFields() {
      renderChFields($("ch-fields"), $("ch-type-sel")?.value, {}, false);
    }

    document.addEventListener("submit", async (e) => {
      const form = e.target;
      if (!(form instanceof HTMLFormElement)) return;
      const id = form.getAttribute("id");
      if (!["f-acc", "f-acc-edit", "f-inst", "f-inst-edit", "f-ch", "f-ch-edit"].includes(id)) return;
      e.preventDefault();
      const fd = new FormData(form);
      const raw = Object.fromEntries(fd.entries());
      const submitBtn = form.querySelector('button[type="submit"]');
      const origBtnHtml = submitBtn ? submitBtn.innerHTML : "";
      const cancelBtn = form.querySelector('button.secondary');
      const hintEl = $("acc-probe-hint");
      try {
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.innerHTML = '<span class="spinner"></span>' + (id === "f-acc" ? "正在保存并检测权限..." : "处理中...");
        }
        if (cancelBtn) cancelBtn.disabled = true;
        if (id === "f-acc" && hintEl) hintEl.classList.remove("hidden");

        let probeResult = null;
        if (id === "f-acc") {
          raw.enable_overseas = fd.get("enable_overseas") ? 1 : 0;
          raw.enable_mainland = fd.get("enable_mainland") ? 1 : 0;
          probeResult = await api("/accounts", { method: "POST", body: JSON.stringify(raw) });
        } else if (id === "f-acc-edit") {
          const accId = raw.record_id;
          delete raw.record_id;
          raw.enable_overseas = fd.get("enable_overseas") ? 1 : 0;
          raw.enable_mainland = fd.get("enable_mainland") ? 1 : 0;
          raw.enable_cloudmonitor = fd.get("enable_cloudmonitor") ? 1 : 0;
          raw.enable_billing = fd.get("enable_billing") ? 1 : 0;
          await api("/accounts/" + encodeURIComponent(accId), { method: "PUT", body: JSON.stringify(raw) });
        } else if (id === "f-inst") {
          raw.auto_resume_monthly = fd.get("auto_resume_monthly") ? 1 : 0;
          raw.spot_keepalive = fd.get("spot_keepalive") ? 1 : 0;
          await api("/instances", { method: "POST", body: JSON.stringify(raw) });
        } else if (id === "f-inst-edit") {
          const instId = raw.record_id;
          delete raw.record_id;
          raw.auto_resume_monthly = fd.get("auto_resume_monthly") ? 1 : 0;
          raw.spot_keepalive = fd.get("spot_keepalive") ? 1 : 0;
          await api("/instances/" + encodeURIComponent(instId), { method: "PUT", body: JSON.stringify(raw) });
        } else if (id === "f-ch") {
          const { name, type, ...config } = raw;
          await api("/channels", { method: "POST", body: JSON.stringify({ name, type, config }) });
        } else if (id === "f-ch-edit") {
          const chId = raw.record_id;
          const { name, type, record_id, ...config } = raw;
          await api("/channels/" + encodeURIComponent(chId), { method: "PUT", body: JSON.stringify({ name, config }) });
        }
        closeModal();
        toast("保存成功");
        await loadAll();
        if (probeResult && probeResult.capabilities) {
          showProbeSummary("账号已添加 · 自动权限检测结果", probeResult);
        }
      } catch (err) {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.innerHTML = origBtnHtml;
        }
        if (cancelBtn) cancelBtn.disabled = false;
        if (hintEl) hintEl.classList.add("hidden");
        toast("保存失败: " + err.message);
      }
    });

    document.querySelectorAll(".tab").forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const target = btn.dataset.tab;
        ["overview", "accounts", "channels", "settings", "logs"].forEach((t) => {
          $("tab-" + t).classList.toggle("hidden", t !== target);
        });
      };
    });

    document.querySelectorAll(".subtab").forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll(".subtab").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.logTab = btn.dataset.logtab;
        loadLogs(1);
      };
    });
    $("log-first").onclick = () => loadLogs(1);
    $("log-prev").onclick = () => loadLogs(Math.max(1, state.logPage - 1));
    $("log-next").onclick = () => loadLogs(Math.min(state.logTotalPages, state.logPage + 1));
    $("log-last").onclick = () => loadLogs(state.logTotalPages);
    $("log-jump").onsubmit = (e) => {
      e.preventDefault();
      loadLogs($("log-page-number").valueAsNumber);
    };
    $("log-search-form").onsubmit = (e) => {
      e.preventDefault();
      state.logQuery = $("log-query").value.trim();
      loadLogs(1);
    };
    $("log-clear").onclick = () => {
      $("log-query").value = state.logQuery = "";
      loadLogs(1);
    };
    $("inst-acc-filter").onchange = () => { state.instAccFilter = $("inst-acc-filter").value; renderOverview(); };
    $("btn-unit-toggle").onclick = () => {
      state.unitBase = state.unitBase === 1024 ? 1000 : 1024;
      localStorage.setItem("cdt_unit_base", String(state.unitBase));
      renderOverview();
    };
    document.querySelectorAll("#chart-range-group .seg-btn").forEach((btn) => {
      btn.onclick = () => switchChartRange(btn.dataset.range);
    });
    document.querySelectorAll("#chart-mode-group .seg-btn").forEach((btn) => {
      btn.onclick = () => switchChartMode(btn.dataset.mode);
    });
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.overview && !$("tab-overview").classList.contains("hidden")) {
          renderChart(state.overview.history || []);
        }
      }, 120);
    });

    $("login-form").onsubmit = async (e) => {
      e.preventDefault();
      $("login-err").textContent = "";
      try {
        await api("/auth/login", { method: "POST", body: JSON.stringify({ password: $("login-pwd").value }) });
        $("login-view").classList.add("hidden");
        $("app-view").classList.remove("hidden");
        await loadAll();
      } catch (err) { $("login-err").textContent = err.message; }
    };

    $("btn-logout").onclick = async () => {
      await api("/auth/logout", { method: "POST" }).catch(() => {});
      location.reload();
    };
    $("btn-refresh").onclick = () => loadAll().then(() => toast("已从本地数据库刷新展示"));
    $("btn-run-now").onclick = async () => {
      const btn = $("btn-run-now");
      const orig = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span>巡检中...';
      try {
        const res = await api("/run-now", { method: "POST" });
        toast(res.reason === "lock_busy" ? "已有巡检正在执行" :
          (res.budgetExhausted ? "巡检部分完成" : "巡检完成") + "，检查 " + res.accountsChecked + " 账号 / " +
          res.instancesChecked + " 实例，发送 " + res.notificationsSent + " 条通知");
        await loadAll();
      } catch (e) { toast("巡检失败: " + e.message); }
      finally {
        btn.disabled = false;
        btn.innerHTML = orig;
      }
    };
    $("btn-gen-uuid").onclick = () => {
      $("set-admin-path").value = crypto.randomUUID();
    };
    $("set-time-zone").onchange = updateTimeZoneInput;
    $("settings-form").onsubmit = async (e) => {
      e.preventDefault();
      try {
        const body = {
          poll_interval_minutes: Number($("set-interval").value),
          daily_report_hour_utc8: Number($("set-report-hour").value),
          log_retention_days: Number($("set-retention-days").value),
          display_time_zone: $("set-time-zone").value === "custom" ? $("set-time-zone-custom").value.trim() : $("set-time-zone").value,
          tg_commands_enabled: $("set-tg-cmd").checked,
        };
        if (!$("set-admin-path").disabled) {
          body.admin_path = $("set-admin-path").value;
        }
        const res = await api("/settings", { method: "PUT", body: JSON.stringify(body) });
        toast("设置已保存");
        if (res.admin_path && res.admin_path !== (BASE || "/")) {
          location.href = res.admin_path;
        } else {
          await loadAll();
        }
      } catch (err) { toast("保存失败: " + err.message); }
    };

    $("btn-export-backup").onclick = async () => {
      try {
        const res = await api("/backup/export", {
          method: "POST",
          body: JSON.stringify({ passphrase: $("backup-pass").value }),
        });
        const blob = new Blob([JSON.stringify(res, null, 2)], { type: "application/json" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "aliyun-cdt-guard-backup-" + new Date().toISOString().slice(0, 10) + ".json";
        a.click();
        toast("加密配置备份已导出");
      } catch (e) { toast("导出失败: " + e.message); }
    };

    $("btn-import-backup").onclick = async () => {
      const file = $("backup-file").files?.[0];
      if (!file) { toast("请先选择备份 JSON 文件"); return; }
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const res = await api("/backup/import", {
          method: "POST",
          body: JSON.stringify({ encrypted: parsed.encrypted, passphrase: $("backup-pass").value }),
        });
        toast("恢复成功：" + res.accCount + " 账号 / " + res.instCount + " 实例 / " + res.chCount + " 渠道");
        await loadAll();
      } catch (e) { toast("导入失败: " + e.message); }
    };

    (async () => {
      try {
        await api("/auth/me");
        $("app-view").classList.remove("hidden");
        await loadAll();
      } catch {
        $("login-view").classList.remove("hidden");
      }
    })();
  </script>
</body>
</html>`;
}
