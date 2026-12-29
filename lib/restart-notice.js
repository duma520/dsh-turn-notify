/**
 * 重启前后各发一条通知。
 *
 * 【为什么要跟 dsh-restart 合作，而不是自己在重启时发】
 * 本插件跑在 DSH 进程里，DSH 被 `Stop-Process` 杀掉的那一刻，本进程的任何回调
 * 都不会再执行。「重启前」这条消息只能在**停进程之前**发出去，而停进程的是
 * dsh-restart 的 worker（脱离进程树的独立 PowerShell）。所以分工是：
 *   · dsh-restart 在投递 worker 之前写一个约定文件（announce/…），worker 在
 *     真正 Stop-Process 之前的最后一步写出「马上要停了」的标记；
 *   · 本插件在**启动时**读那个标记：标记新鲜就说明这次启动是重启器拉起来的，
 *     于是补发「已重启完成」；同时轮询标记目录，看到「即将重启」就先发一条。
 *
 * 【为什么用文件而不是跨插件 import】
 * 两个插件各自有独立的 profile 加载顺序，import 对方既拿不到对方已加载的实例，
 * 又会把对方的 index.js 一起执行（它会注册 webServer/tools，在别人的上下文里
 * 跑会出错 —— dsh-turn-notify 的 bridge.js 已经踩过这个坑，只敢加载子模块）。
 * 文件协议是最松耦合、也最容易人工排查的形式。
 *
 * 【文件格式（由 dsh-restart 写，本模块只读）】
 *   ~/.dsh/dsh-restart/restart-notice.json
 *   { version: 1, phase: 'imminent' | 'done', at: ISO, scheduleId?, callerSessionId?, note? }
 * phase='imminent' 由 worker 在停进程前写；'done' 由新进程的 dsh-restart 在启动
 * 成功后改写。本模块两个都认，并各自只发一次（用 at 去重）。
 *
 * @module restart-notice
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { logLine } from './paths.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 与 dsh-restart 共用的约定路径。刻意写成常量，两边都有一个同样的字符串。 */
export const NOTICE_PATH = join(homedir(), '.dsh', 'dsh-restart', 'restart-notice.json')

/**
 * 标记多久之内算「这次启动就是那次重启」。
 *
 * 取 30 分钟：从 worker 写 imminent、停进程、冷启动到本插件 apply，本机实测
 * 最慢的一次是 12 分钟（恢复流程 factory open 就占了 736 秒）。超过 30 分钟的
 * 标记一律当作历史残留丢掉 —— 否则用户三天后手动打开 DSH 会收到一条陈年通知。
 */
const NOTICE_TTL_MS = 30 * 60 * 1000

/**
 * 回执文件：本插件发完「即将重启」后写，worker 等它出现才停进程。
 *
 * 【为什么需要回执】过去 worker 是「写公告 → 睡固定 4 秒 → 杀进程」，那 4 秒是
 * 猜的。真实发送要经过账号解析 + 网络往返 + 可能的重试，机器慢或网络差时就会
 * 在发送途中被连根杀掉，结果正是「只收到重启后、收不到重启前」。改成回执之后，
 * worker 等的是**事实**而不是估时：本插件说「发出去了」它才停。
 */
export const ACK_PATH = join(homedir(), '.dsh', 'dsh-restart', 'restart-notice-ack.json')

/** 已发过的 at 时间戳，避免同一份标记在每次启动时重复发。 */
const sentAt = new Set()

/** 读标记；不存在、坏 JSON、过期都返回 null。 */
export function readNotice(now = Date.now()) {
  try {
    if (!existsSync(NOTICE_PATH)) return null
    const raw = readFileSync(NOTICE_PATH, 'utf8')
    // PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会写 BOM（EF BB BF），而
    // JSON.parse 见到 BOM 直接抛 —— readNotice 会吞掉异常返回 null，表现是
    // 「公告明明写了却永远收不到」。两边都可能写这个文件，所以读取端一律先剥 BOM，
    // 不能假设写入端一定干净。
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw)
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.version !== 1) return null
    if (parsed.phase !== 'imminent' && parsed.phase !== 'done') return null
    const at = typeof parsed.at === 'string' ? Date.parse(parsed.at) : Number.NaN
    if (!Number.isFinite(at)) return null
    if (now - at > NOTICE_TTL_MS) return null
    if (now - at < -60_000) return null
    return {
      version: 1,
      phase: parsed.phase,
      at: parsed.at,
      atMs: at,
      scheduleId: typeof parsed.scheduleId === 'string' ? parsed.scheduleId : '',
      callerSessionId: typeof parsed.callerSessionId === 'string' ? parsed.callerSessionId : '',
      note: typeof parsed.note === 'string' ? parsed.note : '',
      processName: typeof parsed.processName === 'string' ? parsed.processName : '',
    }
  } catch {
    return null
  }
}

/** 拼一条中文正文。不改写任何外部文本，只做拼接。 */
export function composeNoticeText(notice, { processName } = {}) {
  // 进程名优先取标记里写的那个（dsh-restart 知道它到底在停谁），其次用调用方给的，
  // 最后才退回 'DSH' —— 绝不在这边硬编码某个具体产品名。
  const target = String(notice.processName || processName || 'DSH')
  const lines = []
  if (notice.phase === 'imminent') {
    lines.push(`【即将重启】${target} 正在准备关掉自己。`)
    lines.push(`时间：${notice.at}`)
    if (notice.scheduleId !== '') lines.push(`重启后会补投定时任务：${notice.scheduleId}`)
    lines.push('关掉到重新起来之间这个进程不在了，这条消息就是那段时间的唯一提示。')
  } else {
    lines.push(`【已重启完成】${target} 已经重新起来了。`)
    lines.push(`时间：${notice.at}`)
    if (notice.note !== '') lines.push(notice.note)
    lines.push('重启前在跑的会话如果被中断，按设置里的接续策略处理；没有收到后续消息就说明没有要接续的东西。')
  }
  return lines.join('\n')
}

/**
 * 发一条重启通知。**失败只返回原因，绝不抛** —— 重启通知发不出去不能影响
 * 任何其它功能，尤其不能影响它所在的启动流程。
 */
export async function sendNoticeOnce(bridge, config, notice, options = {}) {
  const key = `${notice.phase}@${notice.at}`
  if (sentAt.has(key)) return { ok: false, skipped: true, reason: '这条标记已经发过' }

  const resolved = await bridge.resolveTargets(config ?? {})
  if (resolved.ok !== true) return { ok: false, skipped: true, reason: String(resolved.error ?? '没有可用目标账号') }

  const title = notice.phase === 'imminent' ? 'DSH 即将重启' : 'DSH 已重启完成'
  const text = composeNoticeText(notice, options)
  const results = []
  for (const account of resolved.targets) {
    const outcome = await bridge.sendToOne({ account, title, text, dryRun: options.dryRun === true })
    results.push({
      channel: String(account.channel ?? ''),
      account: String(account.name ?? ''),
      ok: outcome?.ok === true,
      detail: String(outcome?.error ?? outcome?.detail ?? ''),
    })
  }
  const sent = results.filter((item) => item.ok === true).length
  if (sent > 0) sentAt.add(key)
  const summary = `restart notice ${notice.phase}: ${sent}/${results.length} sent` +
    (results.length > sent ? ` failed=${results.filter((i) => i.ok !== true).map((i) => i.channel + '/' + i.account + ':' + i.detail).join(',')}` : '')
  logLine(summary)
  // 回执只对 imminent 有意义：worker 正等着它决定何时停进程。写失败不影响发送结果。
  if (notice.phase === 'imminent') writeAck({ phase: notice.phase, at: notice.at, sent, total: results.length })
  return { ok: sent > 0, total: results.length, sent, failed: results.length - sent, results, summary }
}

/**
 * 写回执，告诉 worker「这条我已经处理完了，可以停了」。
 *
 * 即使一个账号都没发成功也要写：worker 等的是「本插件已经尽力了」，不是「成功了」。
 * 不写会让 worker 一直等到自己的超时，白白拖慢每一次重启。
 */
export function writeAck(payload) {
  try {
    const dir = dirname(ACK_PATH)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(ACK_PATH, JSON.stringify({ version: 1, at: new Date().toISOString(), ...payload }) + '\n', 'utf8')
    return true
  } catch (error) {
    logLine('restart notice ack failed: ' + String((error && error.message) || error))
    return false
  }
}

/**
 * 处理「启动时该发什么」：读标记，只有 phase='done' 才补发。
 *
 * imminent 那条必须由轮询实时发出；启动时才看到 imminent 说明进程已经被停过又
 * 起来了，那条消息已经失去时效（用户要的是「等几分钟就好」），再补发只会让人
 * 以为又要重启一次。所以这里只认 done。
 */
export async function announceOnStartup(bridge, config, options = {}) {
  const notice = readNotice()
  if (notice === null) return { ok: false, skipped: true, reason: '没有新鲜的重启标记' }
  if (notice.phase !== 'done') return { ok: false, skipped: true, reason: '标记是重启前的，启动时不再补发' }
  return await sendNoticeOnce(bridge, config, notice, options)
}

/**
 * 轮询标记目录，发现新的 imminent 就发。
 *
 * 间隔 1 秒：worker 从写标记到 Stop-Process 之间通常只有几十毫秒（写文件后立刻
 * 杀进程），再慢就发不出去了。轮询本身极轻（读一个小 JSON），不必担心开销。
 * 返回 stop()。
 */
export function watchNotice(bridge, config, options = {}) {
  if (options.enabled === false) return { stop() {} }
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : 1_000
  const timer = setInterval(() => {
    const notice = readNotice()
    if (notice === null || notice.phase !== 'imminent') return
    void sendNoticeOnce(bridge, config, notice, options).catch(() => {
      /* 重启通知失败不影响任何其它功能 */
    })
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  return { stop() { clearInterval(timer) } }
}
