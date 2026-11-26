require('dotenv').config();

module.exports = {
  port: Number(process.env.PORT || 8899),
  dbPath: process.env.DB_PATH || './data/xhs.db',
  gateway: process.env.XHS_GATEWAY || 'https://ark.xiaohongshu.com/ark/open_api/v3/common_controller',
  authorizeUrl: process.env.XHS_AUTHORIZE_URL || 'https://ark.xiaohongshu.com/ark/authorization',
  version: '2.0',
  tokenRefreshAheadMs: Number(process.env.TOKEN_REFRESH_AHEAD_MS || 600000),
  refreshSweepIntervalMs: Number(process.env.REFRESH_SWEEP_INTERVAL_MS || 300000),
  defaultApp: {
    appId: process.env.APP_ID || '',
    appSecret: process.env.APP_SECRET || '',
    redirectUri: process.env.APP_REDIRECT_URI || '',
  },
  // 额外应用批量配置（多应用场景，避免逐个调 POST /api/apps）：
  // EXTRA_APPS_JSON=[{"appId":"...","appSecret":"...","redirectUri":"...","name":"..."}]
  get extraApps() {
    try {
      const raw = process.env.EXTRA_APPS_JSON;
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      console.error('[config] EXTRA_APPS_JSON 解析失败:', e.message);
      return [];
    }
  },
  // ---------- 成功订单监听与上报 ----------
  // 监听轮询间隔（毫秒），默认每 10 秒查一次所有店铺
  monitorIntervalMs: Number(process.env.MONITOR_INTERVAL_MS || 10000),
  // 每次轮询拉取的更新时间窗口（分钟）。平台限制 timeType=2 窗口 ≤30 分钟
  monitorWindowMinutes: Number(process.env.MONITOR_WINDOW_MINUTES || 30),
  // 服务启动时回填的订单时长（分钟），默认最近 60 分钟
  monitorBackfillMinutes: Number(process.env.MONITOR_BACKFILL_MINUTES || 60),
  // ---------- 上报接口（后端确认订单） ----------
  // 上报域名（后端网关所在域名）
  reportBaseUrl: process.env.REPORT_BASE_URL || '',
  // 上报接口 API 前缀（网关路由前缀）
  reportApiPrefix: process.env.REPORT_API_PREFIX || '',
  // 上报接口路径（相对 API 前缀）
  reportPath: process.env.REPORT_PATH || '/agt/order/agtXiaohongshuAffirmOrder',
  // 完整上报地址 = 域名 + API前缀 + 路径；域名未配置则视为未配置
  get reportUrl() {
    return this.reportBaseUrl ? `${this.reportBaseUrl}${this.reportApiPrefix}${this.reportPath}` : '';
  },
  // 上报失败重试次数，默认 3 次
  reportRetryTimes: Number(process.env.REPORT_RETRY_TIMES || 3),
  // 上报重试间隔基数（毫秒），第 n 次重试等待 n * 该值
  reportRetryBackoffMs: Number(process.env.REPORT_RETRY_BACKOFF_MS || 2000),
  // 单事件累计上报尝试上限（含兜底重试），超过后标记终态失败、不再上报
  reportMaxTotalAttempts: Number(process.env.REPORT_MAX_TOTAL_ATTEMPTS || 60),
  // 兜底重试冷却（毫秒）：失败事件距上次尝试不足该时长不重试，避免高频空转上报
  reportRetryCooldownMs: Number(process.env.REPORT_RETRY_COOLDOWN_MS || 300000),
  // 兜底重试期限（毫秒）：事件创建超过该时长仍未成功，标记终态失败、不再上报
  reportRetryDeadlineMs: Number(process.env.REPORT_RETRY_DEADLINE_MS || 86400000),
  // 支付时间过旧过滤（毫秒）：支付超过该时长的订单不再上报（后端按支付时间±30分钟匹配，过久必失败），默认 60 分钟
  reportMaxPaidAgeMs: Number(process.env.REPORT_MAX_PAID_AGE_MS || 3600000),
};
