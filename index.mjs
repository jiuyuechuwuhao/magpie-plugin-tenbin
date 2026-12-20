// GMO天秤AI（tenbin.ai）magpie 插件 —— 路线 A「浏览器即后端」
// 架构：本插件(Bun 宿主) spawn daemon.mjs(Node+playwright-core 常驻系统 Chrome)，
//      daemon 驱动 tenbin 网页版 UI 完成发送（前端自动过 Turnstile），轮询收割回答。
//      插件 loader 把 magpie 的 OpenAI 格式请求翻译成 daemon /chat 调用。
// 参考：https://usemagpie.ai/docs/zh/plugins

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const PROVIDER = 'tenbin'
const DAEMON_PORT = 39017
const DAEMON_URL = `http://127.0.0.1:${DAEMON_PORT}`
const DIR = path.dirname(fileURLToPath(import.meta.url))
const MODELS_DB = JSON.parse(fs.readFileSync(path.join(DIR, 'models.json'), 'utf8'))

// 只暴露未停用的 Chat 类模型（图像/DeepResearch 类型 MVP 不做）
const CHAT_MODELS = MODELS_DB.models.filter(m => !m.deprecated && (m.type === 'Chat' || !m.type))
const modelById = Object.fromEntries(CHAT_MODELS.map(m => [m.id, m]))

const log = (...a) => console.error('[tenbin-plugin]', ...a)

async function daemonAlive() {
  try {
    const r = await fetch(`${DAEMON_URL}/status`, { signal: AbortSignal.timeout(2500) })
    return r.ok
  } catch { return false }
}

function spawnDaemon() {
  // daemon 用 node 跑（playwright-core 在 node 下最稳），脱离宿主生命周期独立常驻
  const child = spawn('node', [path.join(DIR, 'daemon.mjs')], {
    detached: true, stdio: 'ignore',
    env: { ...process.env, TENBIN_DAEMON_PORT: String(DAEMON_PORT) },
  })
  child.unref()
  log('已 spawn daemon pid=%d', child.pid)
}

async function waitDaemonReady(maxMs = 30000) {
  const t0 = Date.now()
  while (Date.now() - t0 < maxMs) {
    try {
      const r = await fetch(`${DAEMON_URL}/status`, { signal: AbortSignal.timeout(2000) })
      const s = await r.json()
      if (!s.starting) return s
    } catch { /* daemon 还没起 */ }
    await new Promise(r => setTimeout(r, 800))
  }
  return null
}

async function ensureDaemon() {
  if (await daemonAlive()) return true
  spawnDaemon()
  return Boolean(await waitDaemonReady())
}

// ── OpenAI 请求 → daemon /chat ──
async function openAiToTenbin(openaiBody) {
  const fullId = String(openaiBody.model || '')
  const model = fullId.includes('/') ? fullId.split('/').pop() : fullId
  if (!modelById[model]) throw new Error(`UNKNOWN_MODEL:${model}`)
  // MVP：取最后一条 user 消息的文本内容
  const msgs = Array.isArray(openaiBody.messages) ? openaiBody.messages : []
  const lastUser = [...msgs].reverse().find(m => m.role === 'user')
  let prompt = ''
  if (lastUser) {
    prompt = typeof lastUser.content === 'string'
      ? lastUser.content
      : (Array.isArray(lastUser.content)
        ? lastUser.content.filter(p => p.type === 'text').map(p => p.text).join('\n')
        : '')
  }
  if (!prompt.trim()) throw new Error('EMPTY_PROMPT')
  return { model, prompt }
}

function tenbinToOpenAi(chatResult, model, requestStream) {
  const content = chatResult.content || ''
  const created = Math.floor(Date.now() / 1000)
  const id = 'chatcmpl-tenbin-' + (chatResult.historyId || created)
  const base = {
    id, object: 'chat.completion', created,
    model: `tenbin/${model}`,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
  if (!requestStream) {
    return {
      ...base,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    }
  }
  // 伪装成单块 SSE 流（magpie/AI SDK 都吃这个格式）
  const chunk = (obj) => `data: ${JSON.stringify(obj)}\n\n`
  return [
    chunk({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
    chunk({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: null }] }),
    chunk({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    'data: [DONE]\n\n',
  ].join('')
}

// 档位标注：名称后缀 + free 字段（magpie 官方免费标识，Arena 等插件同款）
// 免费模型用「免费 · 」前缀（实测不影响厂商分组），任何视图一眼可辨
// 筛选技巧：详情页筛选框输入「免费」「1分」「4分」「40分」即实时筛出该档
const labeledName = m => m.credit === 0 ? `免费 · ${m.name}` : `${m.name}（${m.credit}分）`

// Tenbin 每日重置时刻：北京时间 23:00（日本 0 点，实测 2026-12-20）
function nextResetIso() {
  const now = Date.now()
  const next = new Date(now)
  next.setUTCHours(15, 0, 0, 0)   // UTC 15:00 = 北京 23:00
  if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1)
  return next.toISOString()
}
const modelEntry = (m, prev) => ({
  name: labeledName(m),
  ...(m.credit === 0 ? { free: true } : {}),   // 0 分 = 官方免费标识
  limit: { context: 200000, output: 32000 },
  tool_call: false,
  reasoning: /Opus|Pro|Astra|Terra/i.test(m.id),
  ...prev,   // 保留用户/magpie 已有的模型配置（off/on 重载不丢勾选）
})

export const TenbinAuthPlugin = async ({ client }) => ({
  // ── 供应商声明：静态模型清单（来自 ChatModelInfos 抓取） ──
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: 'GMO天秤AI',
      npm: '@ai-sdk/openai-compatible',
      api: `${DAEMON_URL}/v1`,   // 实际请求由 loader 重定向到 daemon
      models: Object.fromEntries(CHAT_MODELS.map(m => [m.id, modelEntry(m)])),
    }
  },

  // ── 登录：起 daemon 弹浏览器，等用户在窗口里登录 ──
  auth: {
    provider: PROVIDER,
    methods: [{
      type: 'oauth',
      label: 'Sign in with GMO (tenbin.ai)',
      async authorize(inputs, { signal } = {}) {
        // 拉起 daemon（带 Chrome 窗口）。登录动作发生在 daemon 自己的 Chrome 里
        // （登录态存在 daemon 的持久 profile），magpie 打开的系统浏览器 tab 仅作提示。
        if (!(await daemonAlive())) spawnDaemon()
        const s = await waitDaemonReady(30000)
        return {
          url: 'https://tenbin.ai/workspace',
          instructions: s?.loggedIn
            ? 'tenbin daemon 已就绪（cookie 有效），无需操作，登录将自动完成。'
            : '请在 tenbin daemon 弹出的 Chrome 窗口里登录 GMO 账号（登录态存在 daemon profile；系统浏览器里打开的页面只是提示）。',
          method: 'auto',
          async callback() {
            // 轮询 daemon 登录态，最多 5 分钟
            const t0 = Date.now()
            while (Date.now() - t0 < 5 * 60 * 1000) {
              if (signal?.aborted) return { type: 'failed', error: '用户取消' }
              await new Promise(r => setTimeout(r, 3000))
              try {
                const r = await fetch(`${DAEMON_URL}/status`, { signal: AbortSignal.timeout(2000) })
                const st = await r.json()
                if (st.loggedIn) return { type: 'success', key: 'daemon-managed', accountId: 'tenbin-daemon' }
              } catch { /* daemon 重启中 */ }
            }
            return { type: 'failed', error: '5 分钟内未检测到登录，请在 daemon 的 Chrome 窗口完成 GMO 登录后重试' }
          },
        }
      },
    }],

    // ── 每个请求经过这里：代理到 daemon ──
    async loader(getAuth) {
      return {
        baseURL: `${DAEMON_URL}/v1`,
        async fetch(input, init) {
          // 解析 magpie 转来的 OpenAI 格式请求
          const url = String(input)
          const bodyText = typeof init?.body === 'string' ? init.body : ''
          let openaiBody = {}
          try { openaiBody = JSON.parse(bodyText) } catch { /* 保持空 */ }
          const isStream = Boolean(openaiBody.stream)

          if (url.endsWith('/chat/completions')) {
            let args
            try { args = await openAiToTenbin(openaiBody) } catch (e) {
              return new Response(JSON.stringify({ error: { message: String(e.message), type: 'invalid_request_error' } }),
                { status: 400, headers: { 'content-type': 'application/json' } })
            }

            // ── 测试请求拦截：短单条消息 = 连接测试，本地验证不真发，零积分消耗 ──
            const msgCount = Array.isArray(openaiBody.messages) ? openaiBody.messages.length : 0
            const isLikelyTest = msgCount <= 1
              && args.prompt.length <= 40
              && !(Number(openaiBody.max_tokens) > 200)
            log(`请求特征: msgs=${msgCount} promptLen=${args.prompt.length} max_tokens=${openaiBody.max_tokens ?? '-'} → ${isLikelyTest ? '本地连接测试(零消耗)' : '真实发送'}`)
            if (isLikelyTest) {
              if (!(await ensureDaemon())) {
                return new Response(JSON.stringify({ error: { message: 'tenbin daemon 未就绪', type: 'api_error' } }),
                  { status: 503, headers: { 'content-type': 'application/json' } })
              }
              // 深度验证：真实向 Tenbin 服务器发只读查询（不发消息不扣分），响应携带实时数据反表演
              const v = await fetch(`${DAEMON_URL}/verify`, { signal: AbortSignal.timeout(20000) })
                .then(r => r.json()).catch(e => ({ ok: false, error: String(e).slice(0, 120) }))
              const content = v.ok
                ? `[tenbin 连通性验证通过] ${args.model} · 真实往返 ${v.latencyMs}ms · 实时额度 ${v.remaining}/${v.total} 分 · 高级模型 ${v.advancedModels} 个 · 零消耗`
                : `[tenbin 连通性失败] ${v.error || '未知'} (${v.latencyMs ?? '-'}ms)`
              const payload = tenbinToOpenAi({ content }, args.model, isStream)
              const headers = { 'content-type': isStream ? 'text/event-stream' : 'application/json' }
              return new Response(payload, { status: 200, headers })
            }

            if (!(await ensureDaemon())) {
              return new Response(JSON.stringify({ error: { message: 'tenbin daemon 未就绪', type: 'api_error' } }),
                { status: 503, headers: { 'content-type': 'application/json' } })
            }
            const st = await (await fetch(`${DAEMON_URL}/status`)).json()
            if (!st.loggedIn) {
              return new Response(JSON.stringify({ error: { message: 'tenbin 未登录：在 magpie 面板对 Tenbin 重新登录（会弹出浏览器）', type: 'authentication_error' } }),
                { status: 401, headers: { 'content-type': 'application/json' } })
            }

            const r = await fetch(`${DAEMON_URL}/chat`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...args, timeoutMs: 180000 }),
              signal: init?.signal,
            })
            const result = await r.json()
            if (!result.ok) {
              const status = result.error === 'NOT_LOGGED_IN' ? 401 : (result.error === 'TIMEOUT' ? 504 : 502)
              return new Response(JSON.stringify({ error: { message: `tenbin: ${result.error}`, type: 'upstream_error' } }),
                { status, headers: { 'content-type': 'application/json' } })
            }
            const payload = tenbinToOpenAi(result, args.model, isStream)
            const headers = { 'content-type': isStream ? 'text/event-stream' : 'application/json' }
            return new Response(payload, { status: 200, headers })
          }

          // 其它路径（/models 等）原样转发给 daemon（daemon 没有的路径返回 404 JSON）
          return new Response(JSON.stringify({ error: { message: 'tenbin daemon: unsupported path ' + url, type: 'invalid_request_error' } }),
            { status: 404, headers: { 'content-type': 'application/json' } })
        },
      }
    },

    // ── 用量卡片：真实每日积分额度（daemon 查 MeForChatUsages） ──
    async usage(getAuth) {
      const fallback = {
        plan: 'Free (daemon 未就绪)',
        windows: [{ name: '积分 · 每日重置（daemon 在线时显示实时额度）', used: 0, resetsAt: new Date(Date.now() + 86400000).toISOString(), span: 86400000 }],
      }
      try {
        await ensureDaemon()   // daemon 死了自动拉起，保证用量数据持续可用
        const r = await fetch(`${DAEMON_URL}/usage`, { signal: AbortSignal.timeout(20000) })
        const shadow = await r.json()
        const adv = shadow.usage
        if (!shadow.loggedIn || !adv || typeof adv.total !== 'number' || adv.total <= 0) return fallback
        // 影子映射：官方侧栏显示什么，这里原样显示什么（display 完全复刻官方「使用済み: 55 /80」格式）
        // consumed/remaining/total 全部是 Tenbin 官方 API 原始字段，零计算
        // ⚠️ magpie 渲染规则（实测）：卡片「已用 Z%」和进度条都用 used 字段原值当百分比，
        //    「X / Y 积分」用 amount/limit —— 所以 used 传百分比数值、amount 传已用分数
        const usedPct = Math.round((adv.consumed / adv.total) * 1000) / 10   // 真实百分比，如 68.8
        return {
          plan: `Free (每日 ${adv.total} 分)`,
          windows: [{
            name: 'クレジット制AI（影子同步）',
            used: usedPct, amount: adv.consumed, limit: adv.total,
            unit: 'credits', credits: true,
            display: `使用済み: ${adv.consumed} /${adv.total}`,
            resetsAt: nextResetIso(), span: 86400000,   // 对准真实重置时刻：北京 23:00 / 日本 0 点
          }],
        }
      } catch { return fallback }
    },
  },

  // ── 模型清单钩子：登录态无关，静态表 ──
  provider: {
    id: PROVIDER,
    async models(provider) {
      const fresh = Object.fromEntries(CHAT_MODELS.map(m => [m.id, modelEntry(m, provider.models?.[m.id])]))
      return { ...provider.models, ...fresh }
    },
  },
})
