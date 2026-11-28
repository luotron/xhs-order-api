const axios = require('axios');
const db = require('../db');
const config = require('../config');
const orderMonitor = require('./orderMonitor');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 分 → 元（两位小数），空值显示 - */
function yuan(fen) {
  if (fen === null || fen === undefined || fen === '' || Number.isNaN(Number(fen))) return '-';
  return (Number(fen) / 100).toFixed(2);
}

/** 计算字符串显示宽度（中文按 2 个字符宽度），用于对齐表格 */
function strWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += /[\u1100-\uFFFD]/.test(ch) ? 2 : 1;
  return w;
}

function pad(s, w) {
  const padLen = w - strWidth(s);
  return String(s) + (padLen > 0 ? ' '.repeat(padLen) : '');
}

/** 生成日志表格：单号 | 店铺 | 金额 | 支付时间 | 完成时间 */
function renderOrderTable(rows) {
  const headers = ['单号', '店铺', '金额(元)', '支付时间', '完成时间'];
  const data = rows.map((r) => [r.orderId, r.shop, r.amount, r.paidTime, r.finishTime]);
  const widths = headers.map((h, i) => Math.max(strWidth(h), ...data.map((d) => strWidth(d[i]))));

  const border = (l, m, r) => l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r;
  const row = (cells) =>
    '│' + cells.map((c, i) => ` ${pad(c, widths[i])} `).join('│') + '│';

  const lines = [];
  lines.push(border('┌', '┬', '┐'));
  lines.push(row(headers));
  lines.push(border('├', '┼', '┤'));
  for (const d of data) lines.push(row(d));
  lines.push(border('└', '┴', '┘'));
  return lines.join('\n');
}

/** 从事件 payload 提取关键字段（金额来自补全的订单详情） */
function buildSummary(event) {
  let payload;
  try {
    payload = JSON.parse(event.payload || '{}');
  } catch {
    payload = {};
  }
  const detail = payload.detail || {};
  const store = db.getStore(event.seller_id, event.app_id) || {};
  // 金额优先级：订单实付金额 → 商家实际收款 → 定金总额
  const amountFen = detail.totalPayAmount ?? detail.merchantActualReceiveAmount ?? detail.totalDepositAmount ?? null;
  return {
    sellerId: event.seller_id,
    orderId: event.order_id,
    shopName: store.name || event.seller_id,
    amountYuan: yuan(amountFen),
    paidTime: fmtTime(payload.paidTime),
    finishTime: fmtTime(payload.finishTime),
    expressTrackingNo: detail.expressTrackingNo || '',
    expressCompanyCode: detail.expressCompanyCode || '',
    receiver: [payload.receiverProvinceName, payload.receiverCityName, payload.receiverDistrictName]
      .filter(Boolean).join(''),
  };
}

/** 打印一条订单的表格日志（单号/店铺/金额/时间） */
function logOrderTable(event, summary) {
  console.log('[report] ── 监听到支付成功订单，明细如下 ──');
  console.log(renderOrderTable([
    {
      orderId: summary.orderId,
      shop: `${summary.shopName}(${summary.sellerId})`,
      amount: summary.amountYuan,
      paidTime: summary.paidTime,
      finishTime: summary.finishTime,
    },
  ]));
  if (summary.expressTrackingNo) {
    console.log(`[report] 快递: ${summary.expressCompanyCode || ''} ${summary.expressTrackingNo} | 收件: ${summary.receiver}`);
  }
}

/**
 * 上报一条成功订单事件（POST 到后端确认接口 /agt/order/agtXiaohongshuAffirmOrder）。
 * 接口要求（对接文档 2026-11-22）：
 *  - 明文 JSON，无需登录态，Content-Type application/json;charset=UTF-8
 *  - 字段：sellerId(否) orderId(是) shopName(否) amount(是) paidTime(是) finishTime(否)
 * 成功判定（以响应体 code 为准，不能只看 HTTP 状态）：
 *  - code === 200           → 上报成功，标记 2，永不再上报
 *  - code === 100043        → 后端订单已完结（已确认过），同样标记 2，不再上报
 *  - 终态业务失败（100019/100038/100068，以及 500 全部业务拒绝：多条相同/差价过大/参数错误/暂无匹配订单）
 *                           → 标记 4 终态，不再重试上报（匹配窗口为历史窗口，重试不会改变结果）
 *  - 金额未补全（订单详情接口超时）→ 禁止用占位金额上报，按瞬时失败跳过本轮，等兜底重新补全
 *  - 其余失败（网络/HTTP 5xx/100033 锁/100047 日结等）按瞬时失败重试；
 *    单事件累计尝试超过 reportMaxTotalAttempts → 标记 4 终态，防止无限循环上报
 */
async function reportEvent(event, opts = {}) {
  // 支付时间过旧：后端按支付时间±30分钟窗口匹配，过久上报必失败，直接终态跳过、不再重试
  // （手动补报可传 skipPaidAgeCheck=true 绕过：后端匹配窗口是历史窗口，特定订单人工确认场景允许）
  let payload;
  try {
    payload = JSON.parse(event.payload || '{}');
  } catch {
    payload = {};
  }
  const paidAt = Number(payload.paidTime) || 0;
  if (!opts.skipPaidAgeCheck && paidAt && config.reportMaxPaidAgeMs > 0 && Date.now() - paidAt > config.reportMaxPaidAgeMs) {
    db.updateOrderEvent(event.id, {
      report_status: 4,
      last_error: `支付时间过旧（${Math.round((Date.now() - paidAt) / 60000)}分钟前支付），超过上报时效，不再上报`,
    });
    console.error(`[report] 支付时间过旧，标记终态跳过 orderId=${event.order_id}`);
    return false;
  }
  // 超过兜底重试期限：终态失败，不再上报（防止"一直查一直报"）
  const createdAt = Number(event.created_at) || 0;
  if (config.reportRetryDeadlineMs > 0 && createdAt && Date.now() - createdAt > config.reportRetryDeadlineMs) {
    db.updateOrderEvent(event.id, {
      report_status: 4,
      last_error: '超过上报重试期限，停止上报',
    });
    console.error(`[report] 超过重试期限，标记终态失败 orderId=${event.order_id}`);
    return false;
  }
  // 累计尝试已达上限：终态失败，不再上报
  if ((event.attempt_count || 0) >= config.reportMaxTotalAttempts) {
    db.updateOrderEvent(event.id, {
      report_status: 4,
      last_error: `累计上报${event.attempt_count}次未成功，停止重试`,
    });
    console.error(`[report] 累计尝试达上限，标记终态失败 orderId=${event.order_id} attempts=${event.attempt_count}`);
    return false;
  }

  const maxAttempts = config.reportRetryTimes;
  db.updateOrderEvent(event.id, { report_status: 1 });

  // 金额/快递等字段在订单详情接口才有，上报前补全（列表接口不含金额）
  const enrichedPayload = await orderMonitor.enrichEventWithDetail(event);
  const summary = buildSummary({ ...event, payload: JSON.stringify(enrichedPayload) });
  logOrderTable(event, summary);

  // 按接口要求组装入参：接口文档未定义快递字段，不传
  const reportParams = {
    sellerId: summary.sellerId,
    orderId: summary.orderId,
    shopName: summary.shopName,
    amount: summary.amountYuan, // 必填，纯数字金额字符串；金额未补全时禁止用占位值上报（见下方检查）
    paidTime: summary.paidTime, // 必填，yyyy-MM-dd HH:mm:ss
  };
  if (summary.finishTime !== '-') reportParams.finishTime = summary.finishTime; // 可选

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (!config.reportUrl) throw new Error('上报地址未配置（REPORT_BASE_URL）');
      // 金额未补全（订单详情接口超时/失败）：拿占位金额(0.00)上报会被后端判"差价过大"并打成终态，
      // 这里按瞬时失败跳过本轮 POST，等下一轮兜底重新补全金额再上报
      if (summary.amountYuan === '-') {
        throw new Error('金额待补全（订单详情接口暂不可用），稍后重试');
      }
      // 按对接文档：明文 JSON、无登录态（接口在 SaToken freePath 白名单）
      const resp = await axios.post(config.reportUrl, reportParams, {
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          'LOGIN-DEVICE': 'ALIPAY_MONITORING',
          Connection: 'close',
        },
        timeout: 10000,
      });
      const body = resp.data || {};
      const code = Number(body.code);
      const msg = body.msg || '';

      if (code === 200) {
        db.updateOrderEvent(event.id, {
          report_status: 2,
          attempt_count: (event.attempt_count || 0) + attempt,
          last_error: '',
          reported_at: Date.now(),
        });
        console.log(`[report] 上报成功 orderId=${event.order_id} sellerId=${event.seller_id} attempt=${attempt} code=${code}`);
        return true;
      }

      if (code === 100043) {
        // 后端判定订单已完结（无需重复处理）：视为完成，本地标记成功，不再上报
        db.updateOrderEvent(event.id, {
          report_status: 2,
          attempt_count: (event.attempt_count || 0) + attempt,
          last_error: '',
          reported_at: Date.now(),
        });
        console.log(`[report] 后端订单已完结(code=100043)，视为上报完成，不再上报 orderId=${event.order_id} msg=${msg}`);
        return true;
      }

      if ([100019, 100038, 100068].includes(code)) {
        // 商户订单不存在/已调账/状态异常：业务终态，重试无意义
        db.updateOrderEvent(event.id, {
          report_status: 4,
          attempt_count: (event.attempt_count || 0) + attempt,
          last_error: `${code} ${msg}`,
        });
        console.error(`[report] 终态业务失败，标记不再上报 orderId=${event.order_id} code=${code} msg=${msg}`);
        return false;
      }

      if (code === 500) {
        // 500 均为后端业务拒绝（多条相同/差价过大/参数错误/暂无匹配订单）：
        // 匹配窗口是支付时间前 30 分钟的历史窗口，重试不会改变结果（线上实测 0 例重试转成功），
        // 直接标记终态，避免无效重试风暴
        db.updateOrderEvent(event.id, {
          report_status: 4,
          attempt_count: (event.attempt_count || 0) + attempt,
          last_error: `${code} ${msg}`,
        });
        console.error(`[report] 终态业务失败，标记不再上报 orderId=${event.order_id} code=${code} msg=${msg}`);
        return false;
      }

      // 其余业务码（100033 锁/100047 日结/401 等）按瞬时失败进入重试
      throw new Error(`业务失败 code=${code} msg=${msg}`);
    } catch (e) {
      const msg = e.response
        ? `HTTP ${e.response.status} ${typeof e.response.data === 'object' ? JSON.stringify(e.response.data) : e.response.data}`
        : e.message;
      console.error(`[report] 上报失败 orderId=${event.order_id} attempt=${attempt}/${maxAttempts} error=${msg}`);
      db.updateOrderEvent(event.id, { attempt_count: (event.attempt_count || 0) + attempt, last_error: msg });
      if (attempt < maxAttempts) {
        await sleep(attempt * config.reportRetryBackoffMs);
      }
    }
  }

  // 单轮重试耗尽：累计未超上限 → 待兜底(3)；已超上限 → 终态(4)，不再上报
  const total = (event.attempt_count || 0) + maxAttempts;
  if (total >= config.reportMaxTotalAttempts) {
    db.updateOrderEvent(event.id, { report_status: 4, attempt_count: total });
    console.error(`[report] 累计尝试达上限，标记终态失败 orderId=${event.order_id} attempts=${total}`);
  } else {
    db.updateOrderEvent(event.id, { report_status: 3, attempt_count: total });
    console.error(`[report] 重试${maxAttempts}次仍失败，标记待兜底 orderId=${event.order_id} attempts=${total}`);
  }
  return false;
}

let processing = false;

/** 处理队列：待上报(0) → 上报；兜底重试最终失败(3) 的事件（受累计次数上限约束） */
async function processQueue() {
  if (processing) return;
  processing = true;
  try {
    const pending = db.listPendingOrderEvents(100);
    for (const ev of pending) {
      await reportEvent(ev);
    }
    // 兜底：重试耗尽的事件按冷却周期再给机会（超期限/超次数上限的会直接标记终态，不再循环上报）
    const failed = db.listFailedOrderEvents(50, {
      maxTotalAttempts: config.reportMaxTotalAttempts,
      cooldownMs: config.reportRetryCooldownMs,
    });
    for (const ev of failed) {
      console.log(`[report] 兜底重试失败事件 orderId=${ev.order_id} 累计尝试=${ev.attempt_count}`);
      await reportEvent(ev);
    }
  } finally {
    processing = false;
  }
}

function startReporter() {
  // 恢复崩溃卡在"上报中"的事件
  db.resetStuckOrderEvents();
  setInterval(() => {
    processQueue().catch((e) => console.error('[report] 队列处理异常', e.message));
  }, Math.max(config.monitorIntervalMs, 10000));
  console.log(`[report] 上报队列已启动，REPORT_URL=${config.reportUrl || '(未配置)'}，单轮重试=${config.reportRetryTimes}次，累计上限=${config.reportMaxTotalAttempts}次，兜底冷却=${config.reportRetryCooldownMs / 1000}s，期限=${config.reportRetryDeadlineMs / 3600000}h`);
  return processQueue();
}

module.exports = { reportEvent, processQueue, startReporter, buildSummary, renderOrderTable };
