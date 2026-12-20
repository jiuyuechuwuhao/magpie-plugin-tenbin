#!/usr/bin/env node
// Tenbin UI 驱动守护进程
// 原理：常驻一个系统 Chrome（持久 profile），所有请求通过页面上下文发出（自带 cookie/Turnstile 环境），
//      发送动作直接驱动页面 UI（点送信），让前端自己完成 Turnstile→换令牌→提交 的全流程。
// 对插件暴露本地 HTTP API：
//   GET  /status                → { loggedIn, busy, model }
//   POST /chat {model, prompt}  → { ok, content, historyId } （排队串行）
// 环境变量：TENBIN_DAEMON_PORT（默认 39017）、TENBIN_HEADLESS=1（无头，登录后可用）

import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.TENBIN_DAEMON_PORT || 39017);
const GRAPHQL = 'https://graphql.tenbin.ai/graphql';
// 已采集的 persistedQuery hash（Apollo Persisted Queries）
const HASH_HISTORIES = '2d7fc87efac15e348d4b42224089fbf903bf8cc7d2e0a5015b615a30e3fc4232'; // MeForWorkspaceSessionHistories
const HASH_ME_USER = '720b59325bd21488af715f7a84b6d52c08cfac5ede403eb853a717fd568ba8cb';   // MeForUserMe
const HASH_USAGES = '40e0a746a714cddc2e07da606c5651a83a267ee3e549b870db6fd690311e06bc';    // MeForChatUsages（每日积分额度）
const PROFILE_DIR = path.join(os.homedir(), '.config', 'magpie-plugin-tenbin', 'chrome-profile');
const STATE_DIR = path.join(os.homedir(), '.config', 'magpie-plugin-tenbin');

// 主动同步机制：定期向 Tenbin 拉积分并落盘，magpie 何时来问都拿到新鲜值
let latestUsage = null;   // { total, remaining, used, checkedAt }
function persistUsage(u) {
  try { fs.writeFileSync(path.join(STATE_DIR, 'credits-state.json'), JSON.stringify(u, null, 1)); } catch {}
}
async function syncUsage() {
  if (!loggedIn || !page) return null;
  try {
    const r = await gql(page, 'MeForChatUsages', {}, HASH_USAGES);
    const groups = r?.data?.me?.chatUsages || [];
    const adv = groups.find(g => g.modelGroup === 'AdvancedModel');
    if (adv && typeof adv.totalChatCount === 'number' && adv.totalChatCount > 0) {
      // 官方原始字段直接映射，零计算零变造：consumption=已消耗 / remaining=剩余 / total=总额
      latestUsage = {
        total: adv.totalChatCount,
        consumed: adv.consumptionChatCount,
        remaining: adv.remainingChatCount,
        checkedAt: new Date().toISOString(),
      };
      persistUsage(latestUsage);
      return latestUsage;
    }
  } catch (e) { LOG('积分同步失败(下轮重试):', String(e).slice(0, 80)); }
  return null;
}
function startSyncLoop() {
  // 启动后 5s 首查，之后每 60s 主动同步一次（与 magpie 的刷新节奏解耦）
  setTimeout(() => syncUsage().then(u => u && LOG('积分同步:', `${u.used}/${u.total} 已用`)), 5000);
  setInterval(() => syncUsage(), 60000);
}
const LOG = (...a) => console.error('[tenbin-daemon]', ...a);

let ctx = null;
let page = null;
let loggedIn = false;
let busy = false;
let starting = true;

// ── GraphQL（在页面上下文里发，自动带 sessionId cookie） ──
// 稳定性：页面导航瞬间 evaluate 会炸（Execution context destroyed）→ 自动等稳定+回 workspace 重试
async function gql(page, operationName, variables, hash, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await page.evaluate(async ({ GRAPHQL, operationName, variables, hash }) => {
        const res = await fetch(GRAPHQL, {
          method: 'POST',
          credentials: 'include',   // 跨域必须：带上 graphql.tenbin.ai 的 sessionId cookie
          headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json,application/json;q=0.9' },
          body: JSON.stringify({
            operationName, variables,
            extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
          }),
        });
        return await res.json();
      }, { GRAPHQL, operationName, variables, hash });
    } catch (e) {
      if (attempt === retries) throw e;
      LOG(`gql 第${attempt + 1}次失败(${String(e).slice(0, 60)})，2s 后确保页面回 workspace 再重试`);
      await new Promise(r => setTimeout(r, 2000));
      if (!page.url().includes('tenbin.ai')) {
        await page.goto('https://tenbin.ai/workspace', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await page.waitForTimeout(2500);
      }
    }
  }
}

async function checkLogin() {
  try {
    const cookies = await ctx.cookies(['https://graphql.tenbin.ai']);
    const hasSession = cookies.some(c => c.name === 'sessionId');
    if (!hasSession) { loggedIn = false; return false; }
    const r = await gql(page, 'MeForUserMe', {}, HASH_ME_USER);
    const me = r?.data?.meOrNull;
    loggedIn = Boolean(me && (me.id || me.userId || me.email || !me.anonymous));
    LOG('登录态检查:', loggedIn ? '已登录' : '未登录', Object.keys(me || {}).slice(0, 6).join(','));
    return loggedIn;
  } catch (e) {
    LOG('登录检查失败:', String(e).slice(0, 120));
    return false;
  }
}

async function launch() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const headless = process.env.TENBIN_HEADLESS === '1';
  ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: 'chrome',            // 用系统 Chrome，免下载
    headless,
    viewport: { width: 1280, height: 900 },
    args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled'],
  });
  page = ctx.pages()[0] || await ctx.newPage();
  LOG('浏览器已启动 (headless=%s)', headless);

  // cookie 种子：首次启动时注入既有登录态（免二次登录）
  const seedPath = path.join(path.dirname(PROFILE_DIR), 'cookie-seed.json');
  try {
    const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    await ctx.addCookies(seed.cookies.map(c => ({ ...c, expires: c.expires > 0 ? c.expires : -1 })));
    LOG('已注入 %d 个种子 cookie', seed.cookies.length);
  } catch { LOG('无 cookie 种子，走浏览器登录流程'); }

  await page.goto('https://tenbin.ai/workspace', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(4000);
  await checkLogin();
  starting = false;
  startSyncLoop();   // 影子映射：主动定期同步官方额度

  // 每 30s 复查登录态
  setInterval(() => checkLogin().catch(() => {}), 30000);
  // 页面崩溃自愈
  page.on('crash', async () => { LOG('页面崩溃，重开'); page = ctx.pages()[0] || await ctx.newPage(); await page.goto('https://tenbin.ai/workspace').catch(() => {}); });
  // Chrome 被手动关闭 → 整个浏览器自动重启（登录态在持久 profile 里不丢）
  ctx.on('close', () => {
    LOG('浏览器上下文被关闭，5s 后自动重启');
    setTimeout(() => { launch().catch(e => LOG('自动重启失败:', String(e).slice(0, 150))); }, 5000);
  });
}

// ── 核心：通过页面 UI 发一条消息并收割回答 ──
async function sendChat(model, prompt, timeoutMs = 180000) {
  const t0 = Date.now();
  // 1. 回到干净的 workspace 首页
  await page.goto('https://tenbin.ai/workspace', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(2500);

  // 2. 把发送对象设为唯一目标模型（前端启动时从 localStorage 读）
  await page.evaluate((m) => localStorage.setItem('selectedChatModels', JSON.stringify([m])), model);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(3000);

  // 3. 填输入框
  const tb = page.locator('textarea').first();
  await tb.waitFor({ state: 'visible', timeout: 30000 });
  await tb.fill('');
  await tb.fill(prompt);
  await page.waitForTimeout(600);

  // 2.5 安全阀：确认页面「送信先」只有 1 个模型，防止切换失效导致多模型齐扣分
  await page.waitForTimeout(800);
  const targetText = await page.getByText(/送信先\s*\d+\s*\/\s*\d+/).first().textContent({ timeout: 8000 }).catch(() => null);
  LOG('发送目标检查:', targetText);
  if (targetText && !/送信先\s*1\s*\/\s*\d+/.test(targetText)) {
    throw new Error(`SEND_TARGET_MISMATCH: ${targetText.trim()}（模型切换未生效，为避免多模型扣分已中止）`);
  }

  // 4. 点「送信」（前端自此自动完成 Turnstile→换令牌→提交）
  const sendBtn = page.getByRole('button', { name: '送信' }).first();
  try {
    await sendBtn.click({ timeout: 12000 });
  } catch {
    throw new Error('SEND_BUTTON_NOT_FOUND：输入后没有出现送信按钮（可能未登录或模型不可用）');
  }

  // 5. 等 URL 出现 historyId
  try {
    await page.waitForURL(/historyId=/, { timeout: 90000 });
  } catch {
    throw new Error('NO_HISTORY_ID：发送后 90s 未创建会话（Turnstile 可能被卡住）');
  }
  const historyId = new URL(page.url()).searchParams.get('historyId');
  LOG('会话已创建:', historyId, '模型:', model);

  // 6. 轮询收割回答
  while (Date.now() - t0 < timeoutMs) {
    await page.waitForTimeout(2500);
    try {
      const r = await gql(page, 'MeForWorkspaceSessionHistories', { historyId }, HASH_HISTORIES);
      const hist = r?.data?.me?.workspaceSessionHistories?.[0];
      const msgs = hist?.workspaceSessionHistoryMessages || [];
      const target = msgs.find(m => m.model === model);
      if (target) {
        if (target.lastErrorCode) {
          return { ok: false, error: 'MODEL_ERROR:' + target.lastErrorCode, historyId };
        }
        const conv = target.aiConversation?.messages || [];
        const answer = conv.filter(x => x.role === 'assistant').map(x => x.content || '').join('');
        if (answer.trim()) {
          return { ok: true, content: answer, historyId, elapsedMs: Date.now() - t0 };
        }
      }
    } catch (e) {
      LOG('轮询异常(继续):', String(e).slice(0, 100));
    }
  }
  return { ok: false, error: 'TIMEOUT', historyId };
}

// ── 串行队列 ──
let chain = Promise.resolve();
function enqueue(job) {
  const p = chain.then(job, job);
  chain = p.catch(() => {});
  return p;
}

// ── HTTP API ──
const server = http.createServer(async (req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'GET' && req.url === '/status') {
    return json(200, { loggedIn, busy, starting, url: page ? page.url() : null });
  }
  if (req.method === 'GET' && req.url === '/verify') {
    // 深度连通性验证：真实向 Tenbin 服务器发一次只读查询（MeForChatUsages）
    // 不发送消息、不消耗积分，但必须真实网络往返——返回实时延迟与实时额度数字，无法伪造
    const t0 = Date.now();
    try {
      const r = await gql(page, 'MeForChatUsages', {}, HASH_USAGES);
      const latencyMs = Date.now() - t0;
      const groups = r?.data?.me?.chatUsages || [];
      const adv = groups.find(g => g.modelGroup === 'AdvancedModel');
      if (!adv) return json(200, { ok: false, latencyMs, error: 'Tenbin 应答异常（无用量数据）' });
      // 影子映射：官方原始字段原样返回
      return json(200, {
        ok: true, latencyMs,
        consumed: adv.consumptionChatCount, remaining: adv.remainingChatCount, total: adv.totalChatCount,
        advancedModels: (adv.models || []).length,
        checkedAt: new Date().toISOString(),
      });
    } catch (e) {
      return json(200, { ok: false, latencyMs: Date.now() - t0, error: String(e).slice(0, 200) });
    }
  }
  if (req.method === 'GET' && req.url === '/usage') {
    // 影子映射：返回官方字段的同步缓存（≤60s 新鲜度）；缓存空则现查一次
    let u = latestUsage;
    if (!u) u = await syncUsage();
    return json(200, { loggedIn, usage: u });
  }
  if (req.method === 'POST' && req.url === '/chat') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      let args;
      try { args = JSON.parse(body); } catch { return json(400, { ok: false, error: 'BAD_JSON' }); }
      const { model, prompt, timeoutMs } = args;
      if (!model || !prompt) return json(400, { ok: false, error: 'NEED_MODEL_AND_PROMPT' });
      if (!loggedIn) return json(503, { ok: false, error: 'NOT_LOGGED_IN' });
      busy = true;
      enqueue(() => sendChat(model, String(prompt), timeoutMs || 180000))
        .then(r => { busy = false; json(200, r); })
        .catch(e => { busy = false; json(500, { ok: false, error: String(e).slice(0, 300) }); });
    });
    return;
  }
  json(404, { error: 'NOT_FOUND' });
});

server.listen(PORT, '127.0.0.1', () => {
  LOG('HTTP API 就绪: http://127.0.0.1:%d  (status/chat)', PORT);
  launch().catch(e => { LOG('启动失败:', e); process.exit(1); });
});
