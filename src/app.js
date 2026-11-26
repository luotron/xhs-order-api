const express = require('express');
const config = require('./config');
const db = require('./db');
const tokenManager = require('./services/tokenManager');
const orderService = require('./services/orderService');
const xhs = require('./services/xhsClient');
const orderMonitor = require('./services/orderMonitor');
const reportService = require('./services/reportService');

const app = express();
app.use(express.json());

const asyncH = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function getAppId(req) {
  return (req.query.appId || req.body.appId || (config.defaultApp && config.defaultApp.appId)) || '';
}

/**
 * 解析 appId（多应用）：显式传 appId 优先；否则按 sellerId 反查所属应用；再否则默认应用。
 */
function resolveAppId(req, sellerId) {
  const explicit = (req.query && req.query.appId) || (req.body && req.body.appId);
  if (explicit) return explicit;
  if (sellerId) {
    const found = db.findAppIdBySellerId(String(sellerId));
    if (found) return found;
  }
  return getAppId(req);
}

// ---------- 基础 ----------
app.get('/health', (req, res) => res.json({ ok: true, time: Date.now() }));

// ---------- 应用管理 ----------
app.get('/api/apps', (req, res) => {
  res.json({ data: db.listApps() });
});

app.post('/api/apps', (req, res) => {
  const { appId, appSecret, redirectUri, name } = req.body || {};
  if (!appId || !appSecret) return res.status(400).json({ success: false, error: 'appId/appSecret 必填' });
  db.upsertApp({ appId, appSecret, redirectUri: redirectUri || '', name: name || '' });
  res.json({ success: true, data: db.getApp(appId) });
});

// ---------- 店铺管理 ----------
// 说明：店铺不再需要手动注册。控制台添加授权店铺后，主账号在授权页点授权，
// 回调 /callback/xhs/oauth 换 token 时服务会自动登记店铺（sellerId/店铺名入库）。
// 多应用：不传 appId 列出全部应用的店铺；传 appId 只看该应用。
app.get('/api/stores', (req, res) => {
  const appId = (req.query.appId || req.body.appId) || '';
  const stores = db.listStores(appId).map((s) => {
    const cred = db.getCredential(s.seller_id, s.app_id);
    return {
      ...s,
      accessTokenExpiresAt: cred ? cred.access_token_expires_at : 0,
      refreshTokenExpiresAt: cred ? cred.refresh_token_expires_at : 0,
      tokenValid: !!(cred && cred.access_token && Date.now() < cred.access_token_expires_at),
    };
  });
  res.json({ data: stores });
});

/** 生成店铺授权链接（发给店铺主账号打开，授权后自动回调注册店铺并换 token）。多应用：传 ?appId=xxx */
app.get('/api/auth-url', (req, res) => {
  const appId = getAppId(req);
  const appInfo = db.getApp(appId);
  if (!appInfo) return res.status(404).json({ success: false, error: `应用不存在: ${appId}，请先 POST /api/apps 注册` });
  const url = `${config.authorizeUrl}?appId=${appInfo.app_id}&redirectUri=${encodeURIComponent(appInfo.redirect_uri)}`;
  res.json({
    data: {
      appId: appInfo.app_id,
      appName: appInfo.name,
      redirectUri: appInfo.redirect_uri,
      url,
      tips: '请确保开放平台控制台该应用的授权回调地址与 redirectUri 一致（建议配置为 https://服务域名/callback/xhs/oauth/{appId}，授权后自动换 token 登记店铺）',
    },
  });
});

/** 获取店铺可用 accessToken（给业务后端同步 token 用；多应用：appId 缺省时按 sellerId 自动定位应用） */
app.get('/api/stores/:sellerId/token', asyncH(async (req, res) => {
  const appId = resolveAppId(req, req.params.sellerId);
  const token = await tokenManager.getValidAccessToken(appId, String(req.params.sellerId));
  const cred = db.getCredential(String(req.params.sellerId), appId);
  res.json({ data: { appId, accessToken: token, expiresAt: cred.access_token_expires_at } });
}));

app.delete('/api/stores/:sellerId', (req, res) => {
  const appId = resolveAppId(req, req.params.sellerId);
  db.deleteStore(String(req.params.sellerId), appId);
  res.json({ success: true });
});

// ---------- 授权 ----------
/**
 * 控制台配置的"应用授权回调地址"指向本服务：
 *  - 默认应用：GET /callback/xhs/oauth?code=xxx
 *  - 多应用（免注册）：GET /callback/xhs/oauth/{appId}?code=xxx
 *      appId 需已注册（POST /api/apps 或 .env EXTRA_APPS_JSON / 默认应用）；
 *      若未注册但在 EXTRA_APPS_JSON 里，首次回调自动注册
 *  - 多应用（零预配置）：GET /callback/xhs/oauth/{appId}/{appSecret}?code=xxx
 *      回调地址携带密钥，首次授权自动注册应用（无需任何服务侧预配置）
 * 店铺主账号在授权页点"授权"后，平台 302 带 code 跳转过来，本接口自动完成：
 * code 换 token → 持久化（credentials 表）→ 店铺标记已授权。
 */
async function handleOauthCallback(req, res, targetAppId, appSecretFromUrl) {
  const { code, ...restQuery } = req.query;
  console.log('[callback] 收到授权回调', JSON.stringify({
    time: new Date().toISOString(),
    appId: targetAppId,
    withSecret: !!appSecretFromUrl,
    code: code ? `${code.slice(0, 12)}***` : undefined,
    restQuery,
  }));
  if (!code) {
    console.error('[callback] 回调缺少 code，参数=', JSON.stringify(req.query));
    return res.status(400).send('缺少 code');
  }

  // 应用未注册时自动注册：① 回调地址携带密钥；② EXTRA_APPS_JSON 里配置过
  if (!db.getApp(targetAppId)) {
    if (appSecretFromUrl) {
      const host = req.get('host');
      const proto = req.protocol;
      db.upsertApp({
        appId: targetAppId,
        appSecret: appSecretFromUrl,
        redirectUri: `${proto}://${host}/callback/xhs/oauth/${targetAppId}/${appSecretFromUrl}`,
        name: `自动注册-${targetAppId.slice(0, 8)}`,
      });
      console.log(`[callback] 回调地址携带密钥，自动注册应用 appId=${targetAppId}`);
    } else {
      const envApp = config.extraApps.find((a) => a && a.appId === targetAppId);
      if (envApp && envApp.appSecret) {
        db.upsertApp({
          appId: targetAppId,
          appSecret: envApp.appSecret,
          redirectUri: envApp.redirectUri || `${req.protocol}://${req.get('host')}/callback/xhs/oauth/${targetAppId}`,
          name: envApp.name || targetAppId,
        });
        console.log(`[callback] 从 EXTRA_APPS_JSON 自动注册应用 appId=${targetAppId}`);
      }
    }
  }

  try {
    const r = await tokenManager.exchangeCode(targetAppId, code);
    console.log('[callback] 授权成功，店铺信息=', JSON.stringify({
      sellerId: r.sellerId,
      sellerName: r.sellerName,
      appId: r.appId,
      time: new Date().toISOString(),
    }));
    res.send(`授权成功：appId=${r.appId} sellerId=${r.sellerId} sellerName=${r.sellerName}，可关闭本页面`);
  } catch (e) {
    console.error('[callback] code换取token失败', e.message, 'code前缀=', code.slice(0, 12));
    res.status(500).send(`换取token失败: ${e.message}`);
  }
}

// 多应用回调：回调地址携带密钥，首次授权自动注册应用（零预配置）
app.get('/callback/xhs/oauth/:appId/:appSecret', asyncH(async (req, res) => {
  await handleOauthCallback(req, res, String(req.params.appId), String(req.params.appSecret));
}));

// 多应用回调（路径带 appId，各应用控制台回调地址独立配置）
app.get('/callback/xhs/oauth/:appId', asyncH(async (req, res) => {
  await handleOauthCallback(req, res, String(req.params.appId));
}));

// 兼容旧回调（appId 可选，缺省用默认应用）
app.get('/callback/xhs/oauth', asyncH(async (req, res) => {
  const targetAppId = (req.query.appId || (config.defaultApp && config.defaultApp.appId) || '');
  await handleOauthCallback(req, res, targetAppId);
}));

/** 手动 code 换 token：现有订单系统的回调里收到 code 后调用本接口即可完成 token 托管 */
app.post('/api/oauth/exchange', asyncH(async (req, res) => {
  const { code, appId } = req.body || {};
  if (!code) return res.status(400).json({ success: false, error: 'code 必填' });
  const targetAppId = appId || (config.defaultApp && config.defaultApp.appId);
  console.log('[oauth] 手动 code 换 token，code 前缀=', code.slice(0, 12));
  const r = await tokenManager.exchangeCode(targetAppId, code);
  console.log('[oauth] 换 token 成功', JSON.stringify(r));
  res.json({ success: true, data: r });
}));

/** 开发测试：保存控制台"获取测试账号"产生的测试 code */
app.post('/api/test-code', (req, res) => {
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ success: false, error: 'code 必填' });
  db.saveTestCode(code);
  res.json({ success: true });
});

app.get('/api/test-code', (req, res) => {
  const c = db.getLatestTestCode();
  res.json({ data: c || null });
});

// ---------- token 维护 ----------
app.post('/api/stores/:sellerId/refresh', asyncH(async (req, res) => {
  const appId = resolveAppId(req, req.params.sellerId);
  const token = await tokenManager.doRefresh(appId, String(req.params.sellerId));
  const cred = db.getCredential(String(req.params.sellerId), appId);
  res.json({ success: true, data: { appId, accessToken: token, expiresAt: cred.access_token_expires_at } });
}));

app.post('/api/token/sweep', asyncH(async (req, res) => {
  const results = await tokenManager.sweepRefresh();
  res.json({ success: true, data: results });
}));

// ---------- 订单查询 ----------
/**
 * GET /api/order/status?sellerId=xxx&orderId=Pxxxx
 * 返回标准化订单状态
 */
app.get('/api/order/status', asyncH(async (req, res) => {
  const { sellerId, orderId } = req.query;
  if (!sellerId) return res.status(400).json({ success: false, error: '缺少店铺ID sellerId' });
  const appId = resolveAppId(req, sellerId);
  const data = await orderService.queryOrderStatus(appId, { sellerId, orderId });
  res.json({ success: true, data });
}));

/**
 * POST /api/order/list
 * 简化入参（时间由后端计算）：
 *   body: { sellerId, lastHours?=24, lastMinutes?, orderType?, orderStatus?, pageNo?=1, pageSize?=50 }
 * 兼容入参：{ startTime, endTime, timeType, ... }
 */
app.post('/api/order/list', asyncH(async (req, res) => {
  const { sellerId } = req.body || {};
  if (!sellerId) return res.status(400).json({ success: false, error: '缺少店铺ID sellerId' });
  const appId = resolveAppId(req, sellerId);
  const data = await orderService.queryOrderList(appId, req.body || {});
  res.json({ success: true, data });
}));

// ---------- 订单事件（监控/上报状态查看） ----------
/** 查看已捕获的成功订单事件及上报状态（0待上报 1上报中 2上报成功 3上报失败-待兜底 4终态失败-不再上报） */
app.get('/api/order-events', (req, res) => {
  const { sellerId, appId } = req.query;
  let rows;
  if (sellerId && appId) {
    rows = db.db.prepare('SELECT * FROM order_events WHERE seller_id = ? AND app_id = ? ORDER BY id DESC LIMIT 100').all(String(sellerId), String(appId));
  } else if (sellerId) {
    rows = db.db.prepare('SELECT * FROM order_events WHERE seller_id = ? ORDER BY id DESC LIMIT 100').all(String(sellerId));
  } else {
    rows = db.db.prepare('SELECT * FROM order_events ORDER BY id DESC LIMIT 100').all();
  }
  res.json({ success: true, data: { count: rows.length, stats: db.countOrderEvents(), events: rows } });
});

/** 手动触发一次订单轮询（运维/测试用） */
app.post('/api/monitor/poll', asyncH(async (req, res) => {
  const data = await orderMonitor.pollOnce();
  res.json({ success: true, data });
}));

/** 手动重新上报某个事件（按 id，测试/补报用；手动触发会重置累计尝试次数） */
app.post('/api/order-events/:id/report', asyncH(async (req, res) => {
  let ev = db.db.prepare('SELECT * FROM order_events WHERE id = ?').get(Number(req.params.id));
  if (!ev) return res.status(404).json({ success: false, error: '事件不存在' });
  // 重置为待上报并清零累计尝试次数，保证手动补报不受自动重试上限约束
  db.updateOrderEvent(ev.id, { report_status: 0, attempt_count: 0, last_error: '' });
  ev = db.db.prepare('SELECT * FROM order_events WHERE id = ?').get(Number(req.params.id));
  const ok = await reportService.reportEvent(ev);
  res.json({ success: ok, data: { orderId: ev.order_id, ok } });
}));

// ---------- 错误处理 ----------
app.use((err, req, res, next) => {
  if (err instanceof xhs.XhsApiError) {
    return res.status(502).json({ success: false, error: err.message, code: err.errorCode });
  }
  console.error('[error]', err);
  res.status(500).json({ success: false, error: err.message || String(err) });
});

// ---------- 启动 ----------
if (config.defaultApp.appId && config.defaultApp.appSecret) {
  db.upsertApp({
    appId: config.defaultApp.appId,
    appSecret: config.defaultApp.appSecret,
    redirectUri: config.defaultApp.redirectUri,
    name: '默认应用',
  });
  console.log(`[app] 默认应用已同步: ${config.defaultApp.appId}`);
}

// 同步 .env 批量配置的额外应用（EXTRA_APPS_JSON），多应用无需逐个调 POST /api/apps
for (const appCfg of config.extraApps) {
  if (appCfg && appCfg.appId && appCfg.appSecret) {
    db.upsertApp({
      appId: appCfg.appId,
      appSecret: appCfg.appSecret,
      redirectUri: appCfg.redirectUri || '',
      name: appCfg.name || '',
    });
    console.log(`[app] 额外应用已同步: ${appCfg.appId}`);
  }
}

tokenManager.startScheduler();
reportService.startReporter();
orderMonitor.startMonitor();

app.listen(config.port, () => {
  console.log(`小红书订单API服务已启动: http://127.0.0.1:${config.port}`);
  console.log(`网关: ${config.gateway}`);
  console.log('接口文档：GET /api/order/status、POST /api/order/list、POST /api/oauth/exchange、GET /callback/xhs/oauth');
});
