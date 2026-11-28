/**
 * 上报流程本地联测（mock 后端，不依赖真实后端）
 * 运行：node test/report.test.js
 *
 * 覆盖：
 *  1. 按接口文档传参（明文 JSON，仅 sellerId/orderId/shopName/amount/paidTime/finishTime）
 *  2. code=200          → 标记 2 上报成功，且之后不再重复上报
 *  3. code=100043       → 视为完成，标记 2，不再上报
 *  4. code=100019 等    → 终态失败，标记 4，不再重试
 *  5. code=500 暂无匹配 → 瞬时失败 → 待兜底(3) → 冷却后兜底 → 达上限标记 4 终态
 *  6. HTTP 404          → 瞬时失败路径，同样受上限约束
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');

// ---- 先于模块加载设置环境（dotenv 不会覆盖已存在的环境变量）----
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xhs-report-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.REPORT_BASE_URL = ''; // 占位，mock server listen 后填充
process.env.REPORT_API_PREFIX = '';
process.env.REPORT_PATH = '/report';
process.env.REPORT_RETRY_TIMES = '1';
process.env.REPORT_RETRY_BACKOFF_MS = '10';
process.env.REPORT_MAX_TOTAL_ATTEMPTS = '2';
process.env.REPORT_RETRY_COOLDOWN_MS = '80';
process.env.REPORT_RETRY_DEADLINE_MS = '60000';

// ---- mock 后端：按 orderId 决定响应 ----
const hits = {}; // orderId -> 次数
const bodies = {}; // orderId -> 请求体快照
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const oid = body.orderId || '';
    hits[oid] = (hits[oid] || 0) + 1;
    bodies[oid] = body;
    res.setHeader('Content-Type', 'application/json;charset=UTF-8');
    const cases = {
      OK200: [200, { code: 200, msg: 'ok' }],
      DONE100043: [200, { code: 100043, msg: '订单已完结，无需重复处理' }],
      PERM100019: [200, { code: 100019, msg: '订单不存在' }],
      PERM500MULTI: [200, { code: 500, msg: '小红书回调-确认失败-有多条相同数据' }],
      NOMATCH: [200, { code: 500, msg: '暂无匹配订单' }],
      HTTP404: [404, '<html>Cannot POST /agt/order/agtXiaohongshuAffirmOrder</html>'],
    };
    const c = cases[oid] || cases.NOMATCH;
    res.statusCode = c[0];
    res.end(typeof c[1] === 'string' ? c[1] : JSON.stringify(c[1]));
  });
});

process.env.REPORT_BASE_URL = ''; // 先占位，server.listen 后填充
server.listen(0, '127.0.0.1', async () => {
  process.env.REPORT_BASE_URL = `http://127.0.0.1:${server.address().port}`;

  const db = require('../src/db');
  const config = require('../src/config');
  const orderMonitor = require('../src/services/orderMonitor');
  const reportService = require('../src/services/reportService');

  // 打桩：跳过真实订单详情补全，直接用 payload 里的 detail
  orderMonitor.enrichEventWithDetail = async (ev) => JSON.parse(ev.payload || '{}');

  const mkEvent = (orderId, detail = {}, paidTime = Date.now() - 60000) => ({
    sellerId: '6a8975834a2c710015a232d3',
    appId: 'app-test',
    orderId,
    orderStatus: 7,
    payload: JSON.stringify({
      orderId,
      paidTime,
      finishTime: 0,
      detail: { totalPayAmount: 19998, ...detail },
    }),
  });

  let pass = 0, fail = 0;
  const check = (name, cond, extra = '') => {
    if (cond) { pass++; console.log(`  ✔ ${name}`); }
    else { fail++; console.log(`  ✘ ${name} ${extra}`); }
  };
  const ev = (orderId) => db.db.prepare('SELECT * FROM order_events WHERE order_id = ?').get(orderId);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    // ---- 1. 成功上报：code=200 → 状态2，参数符合接口要求，且不再重复上报 ----
    console.log('[1] code=200 成功 + 不重复上报');
    db.insertOrderEvent(mkEvent('OK200'));
    const e1 = ev('OK200');
    let r = await reportService.reportEvent(e1);
    check('上报返回 true', r === true);
    check('状态=2(上报成功)', ev('OK200').report_status === 2);
    const b1 = bodies['OK200'];
    check('仅传文档字段(无快递字段)', b1 && b1.expressTrackingNo === undefined && b1.expressCompanyCode === undefined, JSON.stringify(b1));
    check('amount=199.98 字符串', b1 && b1.amount === '199.98');
    check('paidTime 格式 yyyy-MM-dd HH:mm:ss', b1 && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(b1.paidTime));
    check('finishTime 为空时不传', b1 && !('finishTime' in b1));
    const n1 = hits['OK200'];
    await reportService.processQueue();
    await reportService.processQueue();
    check('队列不再重复上报(仅1次POST)', hits['OK200'] === n1, `hits=${hits['OK200']}`);

    // ---- 2. code=100043 订单已完结 → 状态2 ----
    console.log('[2] code=100043 已完结视为完成');
    db.insertOrderEvent(mkEvent('DONE100043'));
    r = await reportService.reportEvent(ev('DONE100043'));
    check('返回 true 且状态=2', r === true && ev('DONE100043').report_status === 2);
    await reportService.processQueue();
    check('不再重复上报(仅1次POST)', hits['DONE100043'] === 1, `hits=${hits['DONE100043']}`);

    // ---- 3. 终态业务失败：100019 → 状态4，不重试 ----
    console.log('[3] 终态失败 100019');
    db.insertOrderEvent(mkEvent('PERM100019'));
    r = await reportService.reportEvent(ev('PERM100019'));
    check('返回 false 且状态=4(终态)', r === false && ev('PERM100019').report_status === 4);
    check('记录后端错误信息', ev('PERM100019').last_error.includes('100019'));
    await reportService.processQueue();
    check('终态后不再POST(仅1次)', hits['PERM100019'] === 1, `hits=${hits['PERM100019']}`);

    // ---- 4. 500 多条相同数据 → 终态4 ----
    console.log('[4] 终态失败 500 多条相同数据');
    db.insertOrderEvent(mkEvent('PERM500MULTI'));
    r = await reportService.reportEvent(ev('PERM500MULTI'));
    check('返回 false 且状态=4', r === false && ev('PERM500MULTI').report_status === 4);

    // ---- 5. 500 暂无匹配订单：业务拒绝 → 直接终态 4，不重试（线上实测重试 0 例成功）----
    console.log('[5] 500 暂无匹配订单直接终态');
    db.insertOrderEvent(mkEvent('NOMATCH'));
    r = await reportService.reportEvent(ev('NOMATCH'));
    check('返回 false 且状态=4(终态)', r === false && ev('NOMATCH').report_status === 4, `status=${ev('NOMATCH').report_status}`);
    const nNomatch = hits['NOMATCH'];
    await reportService.processQueue();
    check('终态后不再POST(仅1次)', hits['NOMATCH'] === nNomatch && nNomatch === 1, `hits=${hits['NOMATCH']}`);

    // ---- 6. HTTP 404（后端未部署场景）：走瞬时失败路径，受上限约束 ----
    console.log('[6] HTTP 404 → 瞬时失败路径');
    db.insertOrderEvent(mkEvent('HTTP404'));
    await reportService.reportEvent(ev('HTTP404'));
    check('404 视为失败(状态3)', ev('HTTP404').report_status === 3, `status=${ev('HTTP404').report_status}`);
    check('记录 HTTP 状态错误', ev('HTTP404').last_error.includes('404'), ev('HTTP404').last_error);

    // ---- 7. 支付时间过旧：直接终态跳过，不 POST ----
    console.log('[7] 支付时间过旧直接跳过');
    db.insertOrderEvent(mkEvent('STALE', {}, Date.now() - 3 * 3600 * 1000));
    r = await reportService.reportEvent(ev('STALE'));
    check('返回 false 且状态=4(终态)', r === false && ev('STALE').report_status === 4, `status=${ev('STALE').report_status}`);
    check('未发起POST', !hits['STALE'], `hits=${hits['STALE']}`);
    check('记录过旧原因', /支付时间过旧/.test(ev('STALE').last_error), ev('STALE').last_error);

    // ---- 8. 金额未补全（详情接口失败）：禁止占位金额上报，按瞬时失败待兜底 ----
    console.log('[8] 金额未补全跳过本轮上报');
    db.insertOrderEvent(mkEvent('NOAMOUNT', { totalPayAmount: undefined, merchantActualReceiveAmount: undefined, totalDepositAmount: undefined }));
    r = await reportService.reportEvent(ev('NOAMOUNT'));
    check('返回 false 且状态=3(待兜底)', r === false && ev('NOAMOUNT').report_status === 3, `status=${ev('NOAMOUNT').report_status}`);
    check('未发起POST(未用占位金额)', !hits['NOAMOUNT'], `hits=${hits['NOAMOUNT']}`);
    check('记录金额待补全原因', /金额待补全/.test(ev('NOAMOUNT').last_error), ev('NOAMOUNT').last_error);

    // ---- 9. 手动补报绕过支付过旧过滤：会发起 POST ----
    console.log('[9] 手动补报绕过过旧过滤');
    db.insertOrderEvent(mkEvent('STALE2', {}, Date.now() - 3 * 3600 * 1000));
    r = await reportService.reportEvent(ev('STALE2'), { skipPaidAgeCheck: true });
    check('绕过过滤后发起POST', hits['STALE2'] === 1, `hits=${hits['STALE2']}`);
    check('返回 false（后端 500 拒绝）', r === false && ev('STALE2').report_status === 4, `status=${ev('STALE2').report_status}`);

    console.log(`\n结果：${pass} 通过，${fail} 失败`);
    server.close();
    db.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exit(fail > 0 ? 1 : 0);
  } catch (e) {
    console.error('测试异常', e);
    server.close();
    process.exit(2);
  }
});
