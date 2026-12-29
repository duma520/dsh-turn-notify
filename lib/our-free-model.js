/**
 * lib/our-free-model.js —— our-free-model（channel-pack 渠道账号）积分的读取与对比。
 *
 * ## 为什么单独一个模块
 *
 * 这条链路和 WorkBuddy 完全不同，混进 changes.js（已 1300+ 行）只会更难读：
 *  - WorkBuddy 走**宿主 HTTP 路由**（`/plugins/dsh-connect-workbuddy/...`，`auth:'anonymous'`），
 *    host 侧直接 `fetch(origin + path)` 就能拿到；
 *  - our-free-model 的积分没有任何 HTTP 路由，唯一的出口是 channel-pack 的
 *    **进程内 exact Fetch 路由** `/api/channel-pack`，且宿主对 `/api` 统一要求认证，
 *    走网络必然 401。
 *
 * ## 凭什么能读到（不是猜测，是读源码确认的）
 *
 * ⚠️ 注意：**npm 上 `@deepseek-ai/dsh` 0.2.0-rc.2 的公开源码与本体实际运行的代码不一致**，
 * 必须从 `<DSH 安装目录>\resources\app.asar` 提取真实版本为准
 * （提取脚本 `<临时目录>\asar_read.mjs`，产物 `<临时目录>\conn-asar.js`）。
 *
 * `@deepseek-ai/dsh-client-connection` 的 `createSharedFetchHandler(channel)` 真实实现
 * （运行态 `dsh-client-connection/lib/index.js:433-449`）是**双参**：
 *
 * ```js
 * fetch: (request, peer) => {
 *   const pathname = new URL(request.url).pathname
 *   const route = this.fetchRoutes.get(pathname)
 *   if (route?.methods.has(request.method) === true) {
 *     if (peer.principal.kind !== 'owner') return Promise.resolve(new Response('forbidden', { status: 403 }))
 *     return route.fetch(request)
 *   }
 *   ...
 * }
 * ```
 *
 * 所以：**第二参必须是 PeerScope**（用 `connection.browserPeer`，它是 Connection 自持的
 * `{ principal: { kind: 'owner' } }` Peer）。传 AbortSignal 会因 `peer.principal` 为
 * undefined 而抛 `TypeError: Cannot read properties of undefined (reading 'kind')` —— 这个坑
 * 曾让 10 个 provider 同时报同一个错。
 *
 * 但除这一个 owner 校验外**不查 cookie、不做额外认证**；401 只发生在 `register()` 注册到
 * webServer 的那条 prefix 路由里（`admit()` 失败就 `res.end('unauthorized')`）。
 * 所以只要拿到 `ctx.connection`，进程内发一个 Request 就能命中 channel-pack 的 exact 路由。
 *
 * ## 口径纪律
 *
 * 1. **不编造**：拿不到就返回 `ok:false` 并带中文原因，绝不用 0 或旧值冒充。
 * 2. **不泄露凭据**：只取 `accountId` / `nickname` / `balance.total`，凭据一概不碰。
 * 3. **失败账号如实标**：channel-pack 对查失败会给 `balance:null` + `error`，
 *    这种账号**不进合计**，但也**不能当 0**（0 是「已用光」的语义）。
 * 4. **顺序打上游**：channel-pack 的 `credits.balances` 是逐账号顺序查询（避免并发风控），
 *    所以本模块只做一次批量调用，不自己拆成 N 个并发。
 * 5. **codearts / buddy 不算失败**：它们不在 channel-pack 的 `REF_PREFIX_TO_PROVIDER`
 *    表里，调 `credits.balances` 必回「不支持此渠道」，归入 `unsupported` 而非 `failures`。
 *
 * @module our-free-model.js
 */

import { localTime, humanNumber, humanDelta, trendEmoji, accountPrefix } from './format.js'

/** channel-pack 的 exact Fetch 路由。与 vendor/channel-pack/pack.js 的 CHANNEL_PACK_API_PATH 一致。 */
export const CHANNEL_PACK_PATH = '/api/channel-pack'

/** 信封里的 method 字段固定值（pack.js 的 CHANNEL_PACK_ENDPOINT）。 */
export const CHANNEL_PACK_ENDPOINT = 'channel-pack'

/**
 * 兜底 provider 清单。
 *
 * 正常情况下会先问 accountPool 要真实清单（见 listProviders），只有拿不到时才用这张表。
 * 取值来自 `~/.dsh/channel-pack/state.json` 实测的 10 个 provider。
 */
export const FALLBACK_PROVIDERS = [
  'codearts',
  'qoder',
  'qodercn',
  'trae',
  'cline',
  'raccoon',
  'minimax',
  'zcode',
  'loomy',
  'buddy',
]

/** 单次 RPC 的超时：channel-pack 要逐个账号打上游，比其他接口慢，给足 45 秒。 */
const RPC_TIMEOUT_MS = 45000

/**
 * 取进程内的 connection 服务。
 *
 * ## 为什么不能直接 `ctx.connection`
 *
 * Cordis 的 Context 是 Proxy（`cordis/src/reflect.ts:136-170`）：**访问任何没在
 * 插件 `inject` 里声明过的服务属性，Proxy 会直接 throw**
 * `cannot get property "connection" without inject`。
 *
 * 本插件没有（也不该）把 connection 写成硬依赖 —— 老宿主上根本没有这个服务，
 * 硬写会让整个插件加载失败。所以这里走 `ctx.reflect.get(name, false)`
 * 这条**非严格**通道（`reflect.ts:233` + `_getImpl`，`strict=false` 时不校验
 * fiber 状态），服务不存在就返回 undefined，不抛错。
 *
 * 兜底再试一次属性访问，但**必须**用 try/catch 包住 —— 就是忘了包这一层，
 * 才踩出了 `cannot get property "connection" without inject`。
 */
function resolveConnection(ctx) {
  if (ctx === null || ctx === undefined) return null

  // 首选：非严格 reflect 取值，服务不存在也不抛。
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const viaReflect = ctx.reflect.get('connection', false)
      if (viaReflect !== null && viaReflect !== undefined) return viaReflect
    }
  } catch {
    // reflect 本身不可用时继续试下一条路。
  }

  // 次选：ctx.get（同样是 service 解析，strict=true 时只是返回 undefined，不抛）。
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get('connection', false)
      if (viaGet !== null && viaGet !== undefined) return viaGet
    }
  } catch {
    // 没有该服务。
  }

  // 兜底：直接属性访问，必须 catch —— 未声明 inject 时 Proxy 会抛。
  try {
    const direct = ctx.connection
    if (direct !== null && direct !== undefined) return direct
  } catch {
    // 未声明 inject，等同"没有"。
  }

  return null
}

/**
 * 通用服务解析（与 resolveConnection 同一套纪律：一律不走裸属性访问）。
 *
 * @param {object} ctx Cordis 上下文
 * @param {string} name 服务名
 * @returns {any|null}
 */
function resolveService(ctx, name) {
  if (ctx === null || ctx === undefined) return null
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const viaReflect = ctx.reflect.get(name, false)
      if (viaReflect !== null && viaReflect !== undefined) return viaReflect
    }
  } catch {
    // 继续试下一条。
  }
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(name, false)
      if (viaGet !== null && viaGet !== undefined) return viaGet
    }
  } catch {
    // 没有该服务。
  }
  try {
    const direct = ctx[name]
    if (direct !== null && direct !== undefined) return direct
  } catch {
    // 未声明 inject，等同"没有"。
  }
  return null
}

/** 取账号池（只用来枚举 provider，不用它取积分——它没有这个能力）。 */
async function listProviders(ctx) {
  const pool = resolveService(ctx, 'accountPool')
  if (pool === null || pool === undefined) return [...FALLBACK_PROVIDERS]
  let accounts = []
  try {
    accounts = typeof pool.listAllAccounts === 'function' ? await pool.listAllAccounts() : []
  } catch {
    accounts = []
  }
  if (!Array.isArray(accounts) || accounts.length === 0) return [...FALLBACK_PROVIDERS]
  const seen = []
  for (const entry of accounts) {
    const provider = String(entry?.provider ?? '').trim()
    if (provider === '' || seen.includes(provider)) continue
    seen.push(provider)
  }
  return seen.length > 0 ? seen : [...FALLBACK_PROVIDERS]
}

/**
 * 发一次 channel-pack RPC。
 *
 * 信封必须严格照 pack.js 的校验来写，少一个字段就回 `gateway/bad-request`：
 * `{type:'client-request', rpcId:'<string>', method:'channel-pack', payload:{method, payload}}`；
 * content-type 还必须是 application/json（否则 415）。
 *
 * @returns {Promise<{ok:boolean, value?:any, error?:string}>}
 */
export async function callChannelPack(ctx, method, payload, timeoutMs = RPC_TIMEOUT_MS) {
  const connection = resolveConnection(ctx)
  if (connection === null || typeof connection.createSharedFetchHandler !== 'function') {
    return { ok: false, error: '宿主没有 connection 服务（拿不到进程内 fetch），本次跳过' }
  }
  let handler = null
  try {
    handler = connection.createSharedFetchHandler('/api')
  } catch (error) {
    return { ok: false, error: '创建进程内 fetch 失败：' + String(error?.message ?? error) }
  }
  if (handler === null || typeof handler.fetch !== 'function') {
    return { ok: false, error: '宿主的 connection 没有返回可用的 fetch' }
  }

  const body = JSON.stringify({
    type: 'client-request',
    rpcId: 'dsh-turn-notify-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    method: CHANNEL_PACK_ENDPOINT,
    payload: { method, payload: payload ?? {} },
  })

  // 用一个占位 origin：进程内路由只按 pathname 匹配，host 部分不参与。
  const request = new Request('http://127.0.0.1' + CHANNEL_PACK_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body,
  })

  // ⚠️ 必须是 PeerScope，不是 AbortSignal。
  // 运行时（<DSH 安装目录>\resources\app.asar 里的 dsh-client-connection，函数在
  // 提取出的 conn-asar.js 第 437-444 行）的真实签名是 `fetch(request, peer)`，内部第一步就
  //   `if (peer.principal.kind !== 'owner') return 403`
  // —— 传 AbortSignal 会因 `peer.principal` 是 undefined 而抛
  //   `TypeError: Cannot read properties of undefined (reading 'kind')`。
  // 注意 npm 上 0.2.0-rc.2 的公开源码是单参版本，与本体运行的不一致，**以 asar 为准**。
  // `connection.browserPeer` 就是 Connection 自持的 `{principal:{kind:'owner'}}` Peer。
  const peer = connection.browserPeer
  if (peer === null || peer === undefined || typeof peer !== 'object') {
    return { ok: false, error: '宿主的 connection 没有 browserPeer，无法发进程内请求' }
  }
  // fetch 本身不接受 AbortSignal，超时只能在外面 race（不影响 channel-pack 内部继续跑完）。
  const limit = Math.max(1000, Number(timeoutMs) || RPC_TIMEOUT_MS)
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('timeout')
      error.name = 'AbortError'
      reject(error)
    }, limit)
  })
  try {
    const response = await Promise.race([handler.fetch(request, peer), timeout])
    if (response === null || typeof response?.json !== 'function') {
      return { ok: false, error: 'channel-pack 没有返回可解析的响应' }
    }
    if (response.status !== 200) {
      const text = await response.text().catch(() => '')
      return {
        ok: false,
        error: 'channel-pack 返回 HTTP ' + response.status + (text === '' ? '' : '：' + text.slice(0, 160)),
      }
    }
    const envelope = await response.json().catch(() => null)
    if (envelope === null || typeof envelope !== 'object') {
      return { ok: false, error: 'channel-pack 响应不是 JSON' }
    }
    // ⚠️ 响应信封是两层的：{ type:'server-response', rpcId, result:{ok,value}|{ok:false,error} }。
    // 依据 channel-pack 的 reply()（vendor/channel-pack/pack.js:60032）：
    //   Response.json({ type: "server-response", rpcId, result: value })
    // 所以 ok / value / error 全在 envelope.result 里，顶层没有 ok 字段。
    // （早期版本读 envelope.ok，恒为 undefined，于是把成功响应当成"拒绝"并显示"未知错误"。）
    const result = envelope.result
    if (result === null || typeof result !== 'object') {
      return { ok: false, error: 'channel-pack 响应缺少 result 字段' }
    }
    if (result.ok !== true) {
      const why = String(result?.error?.message ?? result?.error?.code ?? '未知错误')
      const code = String(result?.error?.code ?? '')
      return { ok: false, error: 'channel-pack 拒绝了请求：' + why, code }
    }
    return { ok: true, value: result.value }
  } catch (error) {
    if (error?.name === 'AbortError') {
      return { ok: false, error: 'channel-pack 查询超时（超过 ' + Math.round(timeoutMs / 1000) + ' 秒）' }
    }
    // 带上堆栈：这里的 reject 来自宿主/渠道包内部，只有堆栈能定位到具体行。
    // 线上也不隐藏 —— 它不含凭据，且是排查唯一线索。
    const stack = String(error?.stack ?? '')
      .split('\n')
      .slice(0, 6)
      .map((line) => line.trim())
      .join(' ⏎ ')
    return {
      ok: false,
      error: '调用 channel-pack 失败：' + String(error?.message ?? error) + (stack === '' ? '' : '｜堆栈：' + stack),
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 从 credits.balances 的一条记录里取数值；取不到返回 null（绝不返回 0）。 */
function readBalanceValue(item) {
  const total = item?.balance?.total
  if (total === null || total === undefined || total === '') return null
  const value = Number(total)
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null
}

/**
 * 读全部渠道账号的积分。
 *
 * 逐 provider 调 `credits.balances`（channel-pack 一次只认一个 provider）。
 * 单个 provider 失败不拖垮整体：失败原因收进 `failures`，已经读到的照样返回。
 *
 * @returns {Promise<{
 *   ok:boolean, accounts?:Array<{id,accountName,provider,value}>, failures?:Array<{provider,error}>,
 *   skipped?:Array<{id,accountName,provider,error}>, providers?:string[], source?:string,
 *   dataTime?:string, error?:string
 * }>}
 */
export async function probeOurFreeCredits(ctx) {
  const connection = resolveConnection(ctx)
  if (connection === null) {
    return { ok: false, error: '宿主没有 connection 服务，读不到 our-free-model 积分' }
  }

  const providers = await listProviders(ctx)
  if (providers.length === 0) {
    return { ok: false, error: '没有找到任何 our-free-model 渠道账号' }
  }

  const accounts = []
  const skipped = []
  const failures = []
  const unsupported = []

  for (const provider of providers) {
    const outcome = await callChannelPack(ctx, 'credits.balances', { provider })
    if (outcome.ok !== true) {
      // `codearts` / `buddy` 不在 channel-pack 的渠道清单里（REF_PREFIX_TO_PROVIDER 没有它们），
      // 调 credits.balances 会被判成「不支持此渠道」。这不是故障，不该混进 failures 里吓人。
      if (String(outcome.code ?? '') === 'provider-unsupported' || String(outcome.error ?? '').includes('不支持此渠道')) {
        unsupported.push(provider)
        continue
      }
      failures.push({ provider, error: String(outcome.error ?? '未知错误') })
      continue
    }
    const list = Array.isArray(outcome.value?.accounts) ? outcome.value.accounts : []
    if (list.length === 0) continue
    for (const item of list) {
      const id = String(item?.accountId ?? '').trim()
      const value = readBalanceValue(item)
      const name = String(item?.nickname ?? id ?? '').trim() || id
      if (id === '') continue
      if (value === null) {
        // 查失败 / 未配置凭据：如实记原因，不进合计、不当 0。
        const why = String(item?.error ?? '').trim() || '没有返回积分'
        skipped.push({ id, accountName: name, provider, error: why })
        continue
      }
      accounts.push({ id, accountName: name, provider, value })
    }
  }

  if (accounts.length === 0 && skipped.length === 0) {
    const why = failures.length > 0
      ? failures.map((item) => item.provider + '：' + item.error).join('；')
      : '所有渠道都没有已登录账号'
    return { ok: false, error: why, failures, providers, unsupported }
  }

  return {
    ok: true,
    accounts,
    failures,
    skipped,
    unsupported,
    providers,
    source: 'our-free-model 渠道账号积分（channel-pack credits.balances，' + accounts.length + ' 个账号）',
    dataTime: localTime(new Date()),
  }
}

/**
 * 逐账号比对两次读数（回合前 / 回合后，或上次基准 / 本次）。
 *
 * 与 changes.js 的 `diffAccountCredits` 同一套口径（新账号只记基准、消失账号不算变化、
 * 减项优先同向按幅度降序），但**账号键带 provider 前缀**：不同 provider 的 accountId
 * 理论上不会撞，撞了也不该被当成同一个账号。
 *
 * @param {Record<string, number>} oldMap 上次基准（'provider/accountId' → 积分）
 * @param {Array<object>} accounts 本次读数
 * @param {number} minDelta 单账号变化阈值
 * @param {boolean} [onlyIncrease] 只在增加时算变化（v0.1.27）
 */
export function diffOurFreeCredits(oldMap, accounts, minDelta, onlyIncrease) {
  const prev = oldMap && typeof oldMap === 'object' ? oldMap : {}
  const threshold = Number.isFinite(Number(minDelta)) ? Math.abs(Number(minDelta)) : 0
  const list = Array.isArray(accounts) ? accounts : []
  const moved = []
  const seeded = []
  let deltaSum = 0
  let suppressed = 0
  const seen = new Set()

  for (const account of list) {
    const key = String(account?.provider ?? '') + '/' + String(account?.id ?? '')
    if (key === '/') continue
    seen.add(key)
    const nowValue = Number(account?.value)
    if (!Number.isFinite(nowValue)) continue
    const rawOld = prev[key]
    // Number(null) === 0，会把「首次见到」算成「从 0 涨到 X」，必须先显式判空。
    if (rawOld === null || rawOld === undefined || rawOld === '') {
      seeded.push({ key, accountName: String(account?.accountName ?? account?.id ?? key), value: nowValue })
      continue
    }
    const oldValue = Number(rawOld)
    if (!Number.isFinite(oldValue)) {
      seeded.push({ key, accountName: String(account?.accountName ?? account?.id ?? key), value: nowValue })
      continue
    }
    const delta = Math.round((nowValue - oldValue) * 100) / 100
    if (delta === 0) continue
    if (Math.abs(delta) < threshold) continue
    // 「只在增加时提示」：减少的账号不进 moved，但基准照常更新（nextMap 用 probe.accounts 写）。
    if (onlyIncrease === true && delta < 0) {
      suppressed += 1
      continue
    }
    moved.push({
      key,
      id: String(account?.id ?? ''),
      provider: String(account?.provider ?? ''),
      accountName: String(account?.accountName ?? account?.id ?? key),
      oldValue,
      value: nowValue,
      delta,
    })
    deltaSum += delta
  }

  // 减项优先，同向按幅度降序。
  moved.sort((a, b) => {
    if ((a.delta < 0) !== (b.delta < 0)) return a.delta < 0 ? -1 : 1
    return Math.abs(b.delta) - Math.abs(a.delta)
  })

  const gone = []
  for (const key of Object.keys(prev)) {
    if (!seen.has(key)) gone.push(key)
  }

  const rounded = Math.round(deltaSum * 100) / 100
  const total = Number.isFinite(Number(list.length)) ? list.length : 0
  const down = moved.filter((item) => item.delta < 0).length
  const up = moved.length - down

  let reason = ''
  if (moved.length === 0) {
    reason = suppressed > 0
      ? suppressed + ' 个账号积分减少，已按「只在增加时提示」压掉（共 ' + total + ' 个账号）'
      : '本次没有超阈值的变化（共 ' + total + ' 个账号，阈值 ' + humanNumber(threshold, ' 分') + '）'
  } else {
    const parts = []
    if (down > 0) parts.push(down + ' 个账号减少')
    if (up > 0) parts.push(up + ' 个账号增加')
    reason = parts.join('、') + '，合计 ' + humanDelta(rounded, ' 分') + '（共 ' + total + ' 个账号）'
      + (suppressed > 0 ? '（另有 ' + suppressed + ' 个账号减少，已按「只在增加时提示」压掉）' : '')
  }

  return { changed: moved.length > 0, moved, seeded, gone, total, deltaSum: rounded, reason, suppressed }
}

/**
 * 组装「our-free-model 积分变化」候选通知（数值变化分组用）。
 *
 * 与 WorkBuddy 的 `buildCreditsPluginCandidate` 结构性一致，仅换标识与文案，
 * 让两种积分变化在通知里可区分（🎟️ vs 🧩）。
 */
export function buildOurFreeCreditsCandidate(now, moved, deltaSum, total) {
  const list = Array.isArray(moved) ? moved : []
  const down = list.filter((item) => item.delta < 0).length
  const up = list.length - down
  const parts = []
  if (down > 0) parts.push(down + ' 个账号减少')
  if (up > 0) parts.push(up + ' 个账号增加')

  return {
    kind: 'ourFreeCreditsChange',
    sessionId: '',
    cwd: '',
    title: '',
    // v0.1.22：与 WorkBuddy 多账号版式对齐 —— 说明行只说方向，
    // 合计与账号总数搬进数值行；「0 分（合计基准）」那个假基准一并删掉。
    detail: (parts.length > 0 ? parts.join('、') : '账号数不变') + '，逐账号见下',
    oldText: '',
    newText: '合计 ' + humanDelta(deltaSum, ' 分') + '（共 ' + Number(total) + ' 个账号）' +
      trendEmoji(deltaSum),
    deltaText: '',
    source: 'our-free-model 渠道账号积分（channel-pack credits.balances）',
    dataTime: localTime(now instanceof Date ? now : new Date()),
    stale: false,
    // v0.1.10 起 WorkBuddy 那边已确认「不截断」，这里保持一致。
    extraLines: list.map((item) => accountPrefix(item.accountName ?? item.id ?? '账号', item.provider) +
      humanNumber(item.oldValue, ' 分') + ' ➡️ ' + humanNumber(item.value, ' 分') +
      '（' + humanDelta(item.delta, ' 分') + '）' + trendEmoji(item.delta)),
  }
}

/** 把账号表压成「key → 积分」的基准表，供下次比对。 */
export function toBaseline(accounts) {
  const map = {}
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const key = String(account?.provider ?? '') + '/' + String(account?.id ?? '')
    if (key === '/') continue
    // ⚠️ 必须用 numOrNull 而不是 Number()：Number(null) === 0，
    // 会把「查不到积分」写成 0 分基准，下次就会报一笔「从 0 涨上来」的假账。
    const value = numOrNull(account?.value)
    if (value === null) continue
    map[key] = Math.round(value * 100) / 100
  }
  return map
}

/**
 * 把账号表压成「key → 账号名」，与 toBaseline 配套落盘。
 *
 * 为什么单独存名字：基准表只有 'provider/accountId' 这种键，
 * 快照兜底时如果只剩键，正文里就只能写 id —— 用户认不出是哪个账号。
 */
export function toNameMap(accounts) {
  const map = {}
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const key = String(account?.provider ?? '') + '/' + String(account?.id ?? '')
    if (key === '/') continue
    const name = String(account?.accountName ?? '').trim()
    if (name !== '') map[key] = name
  }
  return map
}

/**
 * 两个时刻的账号表配对（回合前 → 回合后）。只在一边出现的账号，另一边写 null。
 *
 * 键用 `provider/accountId`：不同渠道的 accountId 理论上不会撞，
 * 撞了也不该被当成同一个账号（这正是把 provider 拼进键的理由）。
 *
 * @returns {Array<{key:string,provider:string,name:string,before:number|null,after:number|null}>}
 */
export function pairOurFreeCredits(beforeList, afterList) {
  const keyOf = (item) => String(item?.provider ?? '') + '/' + String(item?.id ?? '')
  const map = new Map()
  for (const item of Array.isArray(beforeList) ? beforeList : []) {
    const key = keyOf(item)
    if (key === '/') continue
    map.set(key, {
      key,
      provider: String(item?.provider ?? ''),
      name: String(item?.accountName ?? item?.id ?? key),
      before: numOrNull(item?.value),
      after: null,
    })
  }
  for (const item of Array.isArray(afterList) ? afterList : []) {
    const key = keyOf(item)
    if (key === '/') continue
    const hit = map.get(key)
    if (hit) {
      hit.after = numOrNull(item?.value)
      hit.name = String(item?.accountName ?? hit.name)
    } else {
      map.set(key, {
        key,
        provider: String(item?.provider ?? ''),
        name: String(item?.accountName ?? item?.id ?? key),
        before: null,
        after: numOrNull(item?.value),
      })
    }
  }
  return [...map.values()]
}

/**
 * 积分「回合前 → 回合后」明细：**全部账号都列**，不截断（与 WorkBuddy 口径一致）。
 *
 * @returns {{lines:string[], summary:string, movedCount:number}}
 */
export function describeOurFreeCreditsPair(pairs, minDelta) {
  const list = Array.isArray(pairs) ? pairs : []
  const threshold = Number.isFinite(Number(minDelta)) ? Math.abs(Number(minDelta)) : 0
  const moved = []
  for (const pair of list) {
    const delta = diffOf(pair.after, pair.before)
    if (delta !== null && delta !== 0 && Math.abs(delta) >= threshold) moved.push({ delta })
  }
  // 减项优先、同向按幅度降序（与 diffOurFreeCredits 口径一致）。
  moved.sort((a, b) => {
    if ((a.delta < 0) !== (b.delta < 0)) return a.delta < 0 ? -1 : 1
    return Math.abs(b.delta) - Math.abs(a.delta)
  })

  const lines = []
  for (const pair of list) {
    const delta = diffOf(pair.after, pair.before)
    lines.push(accountPrefix(pair.name, pair.provider) +
      (pair.before === null ? '未采到' : humanNumber(pair.before, ' 分')) + ' ➡️ ' +
      (pair.after === null ? '未采到' : humanNumber(pair.after, ' 分')) + deltaTagOf(delta))
  }

  let summary = ''
  if (moved.length > 0) {
    const sum = Math.round(moved.reduce((acc, item) => acc + item.delta, 0) * 100) / 100
    summary = moved.length + ' 个账号有变化，合计 ' + humanDelta(sum, ' 分') +
      trendEmoji(sum) + '（共 ' + list.length + ' 个账号）'
  }
  return { lines, summary, movedCount: moved.length }
}

/** 单侧账号清单（只采到一边时用），最多列 20 个，超出写「还有 N 个」。 */
export function describeOurFreeCreditsList(accounts) {
  const list = Array.isArray(accounts) ? accounts : []
  const lines = []
  const shown = list.slice(0, 20)
  for (const item of shown) {
    const name = String(item?.accountName ?? item?.id ?? '账号')
    const provider = String(item?.provider ?? '')
    const value = numOrNull(item?.value)
    lines.push(accountPrefix(name, provider) +
      (value === null ? '未采到' : humanNumber(value, ' 分')))
  }
  if (list.length > shown.length) {
    lines.push('· 还有 ' + (list.length - shown.length) + ' 个账号未列出')
  }
  return lines
}

/** 两个值都有才算差值；缺一返回 null（绝不拿 0 顶替）。 */
function diffOf(after, before) {
  if (after === null || after === undefined || before === null || before === undefined) return null
  const a = Number(after)
  const b = Number(before)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return Math.round((a - b) * 100) / 100
}

/** 差值片段：变化写「（-4.29 分）🔻」，无变化不写。 */
function deltaTagOf(delta) {
  if (delta === null || delta === 0) return ''
  return '（' + humanDelta(delta, ' 分') + '）' + trendEmoji(delta)
}

/** 同 changes.js 的 numOrNull：Number(null) === 0 会骗人，必须先显式判空。 */
function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * 只读诊断：报告「数据源拿不拿得到」，**不发任何网络请求**。
 *
 * 用途是排错——用户问「为什么 our-free-model 积分那条一直没出现」时，
 * 先看这里：没有 connection 服务就是宿主版本不匹配，provider 列表为空就是
 * 一个渠道账号都没登录。两者都不需要打上游就能分辨。
 */
export async function describeOurFreeSource(ctx) {
  const connection = resolveConnection(ctx)
  const pool = resolveService(ctx, 'accountPool')
  const providers = connection === null ? [] : await listProviders(ctx)
  const issues = []
  if (connection === null) {
    issues.push('宿主没有 connection 服务，读不到 channel-pack（DSH 版本过旧？）')
  } else if (typeof connection.createSharedFetchHandler !== 'function') {
    issues.push('connection 服务没有 createSharedFetchHandler，无法进程内调用')
  }
  if (pool === null) {
    issues.push('没有 accountPool 服务，只能按兜底清单猜 provider')
  }
  if (connection !== null && providers.length === 0) {
    issues.push('没有找到任何渠道账号')
  }
  return {
    ok: issues.length === 0,
    hasConnection: connection !== null,
    hasAccountPool: pool !== null,
    providers,
    providerCount: providers.length,
    fromFallback: pool === null,
    issues,
    path: CHANNEL_PACK_PATH,
    note: '读 channel-pack 的 credits.balances（进程内 exact Fetch 路由，绕过宿主 401）',
  }
}

/** 汇总合计分（只算成功读到的账号）。 */
export function sumCredits(accounts) {
  let sum = 0
  for (const account of Array.isArray(accounts) ? accounts : []) {
    // 同 toBaseline：Number(null) === 0 会把「没查到」算成 0，必须显式判空。
    const value = numOrNull(account?.value)
    if (value !== null) sum += value
  }
  return Math.round(sum * 100) / 100
}
