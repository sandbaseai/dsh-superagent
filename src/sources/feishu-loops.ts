/** Feishu background loops: live event stream consumer, chat/topic history backfill, chat name refresh, and subscribed thread polling. */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { threadKey, type Thread, type Trigger } from '../core/index.ts'
import { isAlertThread, looksLikeAlert, type FeishuAlert } from './feishu-alert.ts'
import { feishuChatLink } from './feishu-channel.ts'
import type { FeishuBot } from '../deployment.ts'
import { validItems, type Tally } from '../infra/commands.ts'
import { readFeishu, type FeishuRef } from './feishu-read.ts'
import { feishuRef, feishuTime, feishuTrigger, HistoricalMessageSchema, historyEvent, HistoryPageSchema, SOURCE, topicEvent }
  from './feishu-trigger.ts'
import { health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { repeatNotice } from './feishu-repeat.ts'
import { POLL_HORIZON_MS, polled, pollThreads as pollEach } from './poll.ts'
/**
 * How far each history round reaches back before the previous round's start. Feishu's history API can list a message some
 * seconds after it was sent; a round that ends in that gap moves past it, and when the live event stream is down too (as
 * it is for another bot's messages) the message is never read. Trigger IDs deduplicate what the overlap reads again.
 */
export const HISTORY_OVERLAP_MS = 10 * 60_000
const historyCursorAt = (started: string): string => new Date(Date.parse(started) - HISTORY_OVERLAP_MS).toISOString()
import type { FeishuConfig } from './feishu.ts'

export const runFeishu = (ctx: SourceContext, signal: AbortSignal): Promise<unknown> => {
  const tally = { skipped: 0 }
  return Promise.allSettled([watch(ctx, signal), backfillLoop(ctx, signal, tally),
    subscriptionLoop(ctx, signal, tally), chatNamesLoop(ctx, signal)])
}
const enabled = (ctx: SourceContext): FeishuConfig | undefined => ctx.config<FeishuConfig>(SOURCE)
const bot = (ctx: SourceContext): FeishuBot => {
  const resolved = ctx.deployment.feishu
  if (!resolved) throw new Error('The Feishu Source has no working bot CLI')
  return resolved
}
/** How many bot messages in a row that look like alerts but do not parse report the `alerts` entry as an error. */
export const UNPARSED_ALERTS = 3
const unparsedAlerts = new WeakMap<SourceContext, number>()
/** Counts a newly stored bot message toward the `alerts` entry: a parsed alert clears it, an alert-shaped message that did not parse adds one. */
export function countAlert(ctx: SourceContext, trigger: Trigger): void {
  if (trigger.human) return
  if (trigger.meta.alert) {
    if (unparsedAlerts.get(ctx)) ctx.report('alerts', health('ready', 'alertsParsed'))
    unparsedAlerts.set(ctx, 0)
    return
  }
  if (!looksLikeAlert(trigger.text)) return
  const count = (unparsedAlerts.get(ctx) ?? 0) + 1
  unparsedAlerts.set(ctx, count)
  const text = (trigger.text.split('\n')[0] ?? '').slice(0, 80)
  if (count >= UNPARSED_ALERTS) ctx.report('alerts', health('error', 'alertsUnparsed', { count: String(count), text }))
}
async function receive(ctx: SourceContext, trigger: Trigger, signal?: AbortSignal): Promise<void> {
  const result = await ctx.receive(trigger)
  const config = enabled(ctx)
  if (result === 'stored') countAlert(ctx, trigger)
  // Only a newly stored alarm is answered; a message read again by an overlapping history round is not.
  if (result === 'stored' && config) await repeatNotice(ctx, trigger, config, signal)
  const chatId = String(trigger.meta.chatId ?? '')
  if (!chatId) return
  const name = ctx.state.get(KV.sources.labels(SOURCE))?.[chatId] ?? chatId
  const chat = trigger.meta.direct === true ? { value: { zh: '私聊', en: 'Direct message' } } : { value: name }
  const alert = trigger.meta.alert as FeishuAlert | undefined
  for (const ref of trigger.threads) {
    const label = alert && isAlertThread(ref.id) ? { label: `${alert.policy} · ${alert.object}` } : {}
    ctx.threads.describe(threadKey(ref), { ...label, url: chatLink(ctx, chatId), facts: { chat } })
  }
}
const chatLink = (ctx: SourceContext, chatId: string): string => feishuChatLink(ctx.deployment.feishu?.brand ?? 'feishu', chatId)
function available(ctx: SourceContext): boolean {
  if (ctx.configured() && ctx.deployment.feishu) return true
  const waiting = health('paused', ctx.configured() ? 'feishuCliUnset' : 'setupPending')
  ctx.report('feishu', ctx.problem ? { state: 'paused', detail: ctx.problem.detail } : waiting)
  return false
}

/** Runs the live event consumer only while the Source is enabled; disabling it stops the consumer within five seconds. */
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the bot; until then nothing runs.
  if (!available(ctx)) return
  let retry: number | undefined
  while (!signal.aborted) {
    if (!enabled(ctx)) {
      ctx.report('feishu', health('paused', 'sourceOff'))
      await delay(5000, undefined, { signal }).catch(() => {})
      continue
    }
    const running = new AbortController()
    const check = setInterval(() => { if (!enabled(ctx)) running.abort() }, 5000)
    const stop = () => running.abort()
    signal.addEventListener('abort', stop, { once: true })
    const began = Date.now()
    try { await consume(ctx, running.signal) }
    catch (error) { if (!running.signal.aborted) ctx.report('feishu', { state: 'error', detail: String(error) }) }
    finally { clearInterval(check); signal.removeEventListener('abort', stop) }
    if (running.signal.aborted) continue
    retry = consumerRetry(retry, Date.now() - began)
    await delay(retry, undefined, { signal }).catch(() => {})
  }
}
/** Wait before restarting the event consumer: 1s after a run that stayed up for a minute, otherwise exponential backoff up to 60s. */
export const consumerRetry = (previous: number | undefined, ranMs: number): number =>
  previous === undefined || ranMs >= 60_000 ? 1000 : Math.min(previous * 2, 60_000)
async function consume(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  const child = spawn(bot(ctx).cli, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
  const stdout = createInterface({ input: child.stdout }); const stderr = createInterface({ input: child.stderr })
  let chain = Promise.resolve(); let diagnostic = ''; let ready = false
  const stop = (): void => { child.stdin.end(); child.kill('SIGTERM') }
  signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(() => { diagnostic = 'Feishu event consumer did not become ready within 45 seconds'; stop() }, 45_000)
  stderr.on('line', (line: string) => {
    diagnostic = line.slice(0, 4000)
    if (line.startsWith('[event] ready')) {
      ready = true; clearTimeout(timeout)
      ctx.report('feishu', { state: 'ready', detail: 'Listening for bot events', at: new Date().toISOString() })
    } else if (/WARN|drop|error/.test(line)) ctx.report('feishu', { state: 'error', detail: diagnostic })
  })
  stdout.on('line', (line: string) => {
    chain = chain.then(async () => {
      if (line.length > 1_048_576) throw new Error('Feishu event exceeds 1 MiB')
      const trigger = feishuTrigger(JSON.parse(line), bot(ctx).botId, bot(ctx).appId)
      // Events already read when the Source is disabled are dropped; the consumer stops shortly after.
      if (!trigger || !enabled(ctx)) return
      const chats = ctx.state.get(KV.feishu.chats) ?? {}
      chats[String(trigger.meta.chatId)] = trigger.meta.direct === true
      ctx.state.set(KV.feishu.chats, chats)
      await receive(ctx, trigger)
    }).catch(error => { ctx.report('feishu', { state: 'error', detail: String(error) }) })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      const exited = (code: number | null) => new Error(`Feishu event consumer exited (${code}, ready=${ready}): ${diagnostic}`)
      child.once('close', (code) => signal.aborted ? resolve() : reject(exited(code)))
    })
  } finally { clearTimeout(timeout); signal.removeEventListener('abort', stop); stdout.close(); stderr.close(); await chain }
}

/** Refreshes the map of joined chats (`chat_id -> name`); throws on failure so the previously stored list remains intact. */
export async function refreshChatNames(ctx: SourceContext, signal?: AbortSignal): Promise<Record<string, string>> {
  const commands = ctx.commands.withSignal(signal)
  const result = z.looseObject({ chats: z.array(z.looseObject({ chat_id: z.string(), name: z.string().nullish() })).optional() })
    .parse(await commands.lark(['im', '+chat-list', '--page-all', '--page-size', '100']))
  const names = Object.fromEntries((result.chats ?? []).filter(chat => chat.name).map(chat => [chat.chat_id, chat.name!]))
  ctx.state.set(KV.sources.labels(SOURCE), names)
  return names
}
/** Refresh display names twice an hour, independently of message delivery. */
async function chatNamesLoop(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!available(ctx)) return
  while (!signal.aborted) {
    if (enabled(ctx)) {
      try { await refreshChatNames(ctx, signal) }
      catch { /* Names are a display aid; the stored list stays until a later read succeeds. */ }
    }
    await delay(30 * 60_000, undefined, { signal }).catch(() => {})
  }
}
// A full sweep of subscribed threads can take much longer than a bounded chat recovery round.
async function subscriptionLoop(ctx: SourceContext, signal: AbortSignal, tally: Tally): Promise<void> {
  await ctx.ready
  if (!available(ctx)) return
  while (!signal.aborted) {
    if (enabled(ctx) && !ctx.commands.feishuQuotaPaused) await pollThreads(ctx, signal, tally)
    await delay(60_000, undefined, { signal }).catch(() => {})
  }
}
async function backfillLoop(ctx: SourceContext, signal: AbortSignal, tally: Tally): Promise<void> {
  await ctx.ready
  if (!available(ctx)) { ctx.report('history', health('paused', 'feishuBotMissing')); return }
  if (!unparsedAlerts.get(ctx)) ctx.report('alerts', health('ready', 'alertsParsed'))
  while (!signal.aborted) {
    const config = enabled(ctx)
    if (!config) {
      ctx.report('history', health('paused', 'sourceOff'))
      await delay(60_000, undefined, { signal }).catch(() => {})
      continue
    }
    const seen = ctx.state.get(KV.feishu.chats) ?? {}
    const known = Object.entries(seen).filter(([, direct]) => direct && config.directMessages)
    const chats = { ...Object.fromEntries(config.chats.map(chat => [chat.chatId, false])), ...Object.fromEntries(known) }
    const errors: string[] = []
    const queue = Object.entries(chats)
    // Two bounded consumers let a quiet group advance even while another waits on the CLI.
    const recover = async () => {
      while (queue.length && !signal.aborted && !ctx.commands.feishuQuotaPaused) {
        const [chatId, direct] = queue.shift()!
        const started = new Date().toISOString()
        const cursorKey = KV.feishu.history(chatId)
        const since = ctx.state.get(cursorKey)
        if (since === undefined) { ctx.state.set(cursorKey, started); continue }
        try {
          await backfillChat(ctx, chatId, direct, since, started, signal, tally)
        } catch (error) {
          if (!signal.aborted) errors.push(chatId + ': ' + (/rate limited/i.test(String(error)) ? 'Error: rate limited' : 'history incomplete'))
        }
      }
    }
    await Promise.all([recover(), recover()])
    const skipped = tally.skipped ? `; ${tally.skipped} unreadable messages skipped` : ''
    if (!errors.length) tally.skipped = 0
    if (!signal.aborted && ctx.commands.feishuQuotaPaused) {
      ctx.report('history', { state: 'paused', detail: 'Feishu monthly API quota exhausted (99991403). History cursors retained.' })
    } else if (!signal.aborted) ctx.report('history', errors.length
      ? { state: 'error', detail: errors.join('\n') }
      : { state: 'ready', detail: `Configured groups and known direct chats recovered${skipped}`, at: new Date().toISOString() })
    await delay(120_000, undefined, { signal }).catch(() => {})
  }
}
// Keep the legacy cursor at the oldest covered window for safe rollback.
const TOPIC_BATCH = 4
export async function backfillChat(ctx: SourceContext, chatId: string, direct: boolean, since: string, until: string,
  signal: AbortSignal, tally: Tally = { skipped: 0 }): Promise<void> {
  const commands = ctx.commands.withSignal(signal)
  const topicsKey = KV.feishu.topics(chatId)
  const topics = { ...ctx.state.get(topicsKey) }
  const syncKey = KV.feishu.sync(chatId)
  const previous = ctx.state.get(syncKey)
  const progressKey = KV.feishu.progress(chatId)
  const progress = ctx.state.get(progressKey) ?? {}
  const scan = async (kind: 'chat' | 'thread', id: string, from: string): Promise<void> => {
    let page: string | undefined
    const pages = new Set<string>()
    do {
      if (signal.aborted) throw signal.reason
      const seconds = (time: string) => String(Math.floor(Date.parse(time) / 1000))
      const parameters = { container_id_type: kind, container_id: id, start_time: seconds(from), end_time: seconds(until),
        sort_type: 'ByCreateTimeAsc', page_size: 50, ...(page ? { page_token: page } : {}) }
      const request = ['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(parameters)]
      const result = HistoryPageSchema.parse(await commands.lark(request))
      for (const message of validItems(HistoricalMessageSchema, result.items, tally)) {
        const outside = message.chat_id !== chatId || (kind === 'thread' && message.thread_id !== id)
        if (outside) throw new Error('Feishu history returned a message outside the requested chat or thread')
        if (message.deleted) continue
        const at = feishuTime(message.create_time)
        if (message.thread_id && !(Date.parse(topics[message.thread_id] ?? '') >= Date.parse(at))) topics[message.thread_id] = at
        const trigger = feishuTrigger(historyEvent(message, chatId, direct), bot(ctx).botId, bot(ctx).appId)
        if (trigger) await receive(ctx, trigger, signal)
      }
      const stuck = result.has_more && (!result.page_token || pages.has(result.page_token))
      if (stuck) throw new Error('Feishu history pagination did not advance')
      page = result.has_more ? result.page_token : undefined
      if (page) pages.add(page)
    } while (page)
  }
  const from = previous?.through ? historyCursorAt(previous.through) : since
  try {
    await scan('chat', chatId, from)
    signal.throwIfAborted()
  } catch (error) {
    if (!signal.aborted) ctx.state.set(syncKey, { total: Object.keys(topics).length, pending: Object.keys(topics).length,
      retries: 0, ...previous, failed: true })
    throw error
  }
  // A quiet topic is forgotten unless a subscribed Thread that is still polled follows it.
  const followed = new Set(ctx.threads.subscribed(SOURCE).filter(thread => polled(ctx, thread))
    .map(thread => String(thread.meta.threadId ?? ctx.triggers.latest(thread.key)?.meta.threadId ?? '')))
  for (const [id, seen] of Object.entries(topics)) {
    const last = progress[id]
    const expiry = Date.parse(seen) + POLL_HORIZON_MS
    if (!followed.has(id) && Date.parse(until) >= expiry && !last?.failed
      && (last ? last.attempted && last.attempted === previous?.through || Date.parse(last.since) >= expiry : Date.parse(since) >= expiry)) {
      delete topics[id]
      delete progress[id]
    } else progress[id] ??= { since: from }
  }
  const ids = Object.keys(topics)
  const next = historyCursorAt(until)
  const save = () => {
    let oldest = next, pending = 0, retries = 0
    for (const id of ids) {
      const item = progress[id]!
      if (item.since < oldest) oldest = item.since
      if (item.since < next || item.failed) pending++
      if (item.failed) retries++
    }
    ctx.state.set(topicsKey, topics)
    ctx.state.set(progressKey, progress)
    ctx.state.set(syncKey, { through: until, failed: false, total: ids.length, pending, retries, oldest })
    ctx.state.set(KV.feishu.history(chatId), oldest)
    return retries
  }
  save()
  // Rotate by attempt time, including failures. Reserve one retry without starving untouched topics.
  ids.sort((a, b) => (progress[a]!.attempted ?? '').localeCompare(progress[b]!.attempted ?? ''))
  const retry = ids.find(id => progress[id]!.failed)
  // The wall-clock budget can expire well before the last slot. Keep the oldest retry near the front.
  const batch = retry ? ids.filter(id => id !== retry) : ids
  if (retry) batch.splice(1, 0, retry)
  const deadline = Date.now() + 25_000
  let firstError: unknown
  for (const id of batch.slice(0, TOPIC_BATCH)) {
    if (Date.now() >= deadline) break
    const item = progress[id]!
    try {
      await scan('thread', id, item.since)
      signal.throwIfAborted()
      progress[id] = { since: next, attempted: until }
    } catch (error) {
      signal.throwIfAborted()
      progress[id] = { since: item.since, attempted: until, failed: true }
      firstError ??= error
      if (ctx.commands.feishuQuotaPaused || /rate limit|429/i.test(String(error))) break
    }
  }
  signal.throwIfAborted()
  if (save()) throw firstError ?? new Error('Feishu topic retries pending')
}

/** Resolves the retained source message reference for polling a subscribed thread. */
export function threadRef(ctx: SourceContext, thread: Thread): FeishuRef | undefined {
  const meta = thread.meta as { sourceTriggerId?: string; chatId?: string; messageId?: string }
  if (meta.chatId && meta.messageId && meta.sourceTriggerId) {
    return { triggerId: meta.sourceTriggerId, chatId: meta.chatId, messageId: meta.messageId }
  }
  const trigger = ctx.triggers.latest(thread.key)
  return trigger ? feishuRef(trigger) : undefined
}
/** Polls subscribed Feishu threads within the polling horizon so replies missed by the live stream become triggers. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, tally?: Tally): Promise<void> {
  // Rotate even across restarts. Never count synthetic alert threads against the budget.
  const keys = ctx.threads.subscribed(SOURCE).filter(t => !isAlertThread(t.ref.id) && polled(ctx, t)).map(t => t.key).sort()
  if (!keys.length || signal?.aborted || ctx.commands.feishuQuotaPaused) return
  const cursor = ctx.state.get(KV.feishu.pollCursor) ?? ''
  const first = Math.max(0, keys.findIndex(key => key > cursor))
  const batch = new Set([keys[first], keys[(first + 1) % keys.length]])
  await pollEach(ctx, SOURCE, () => !!signal?.aborted || ctx.commands.feishuQuotaPaused,
    thread => pollThread(ctx, thread, signal, tally), thread => !batch.has(thread.key))
  if (!signal?.aborted && !ctx.commands.feishuQuotaPaused) ctx.state.set(KV.feishu.pollCursor, keys[(first + 1) % keys.length]!)
}
async function pollThread(ctx: SourceContext, thread: Thread, signal?: AbortSignal, tally?: Tally): Promise<void> {
  // An alert Thread groups notices from the chat history; it has no Feishu topic of its own to read.
  if (isAlertThread(thread.ref.id)) return
  const ref = threadRef(ctx, thread)
  if (!ref) throw new Error('Subscribed thread has no retained source message')
  const config = enabled(ctx)
  // The Source was turned off; the next round polls again.
  if (!config) return
  const commands = ctx.commands.withSignal(signal)
  const pageSize = config.readPageSize
  const checkpoint = KV.feishu.seen(thread.key)
  const known = new Set(ctx.state.get(checkpoint) ?? [])
  const initialized = ctx.state.get(KV.feishu.initialized(thread.key))
  if (!initialized) {
    // Mark root and parent messages as seen on first poll so historical context is not ingested as new triggers.
    for (const section of ['root', 'parent']) {
      const result = await readFeishu(commands, ref, `feishu/${ref.triggerId}/${section}`, pageSize)
      if ('message' in result && result.message) known.add(result.message.message_id)
    }
    ctx.state.set(checkpoint, [...known])
  }
  const direct = ctx.state.get(KV.feishu.chats)?.[ref.chatId] === true
  const since = Date.parse(thread.createdAt)
  const root = thread.ref.id.slice(thread.ref.id.indexOf(':') + 1)
  let resource: string | null = `feishu/${ref.triggerId}/thread`
  while (resource) {
    if (signal?.aborted) return
    const result = await readFeishu(commands, ref, resource, pageSize, 'desc')
    if (!('messages' in result)) throw new Error('Expected Feishu thread messages')
    if (tally && 'skipped' in result) tally.skipped += result.skipped ?? 0
    if ('thread_id' in result && result.thread_id && thread.meta.threadId !== result.thread_id) {
      ctx.threads.patch(thread.key, { threadId: result.thread_id })
    }
    const encounteredKnown = result.messages.some(message => known.has(message.message_id))
    const { botId, appId } = bot(ctx)
    for (const message of result.messages.filter(item => !known.has(item.message_id) && !item.deleted).reverse()) {
      if (signal?.aborted) return
      const trigger = feishuTrigger(topicEvent(message, ref.chatId, direct, root), botId, appId)
      // Ignore messages older than the thread subscription on initial poll.
      if (!trigger || (!initialized && Date.parse(trigger.at) < since)) continue
      await receive(ctx, trigger)
    }
    result.messages.forEach(message => known.add(message.message_id))
    ctx.state.set(checkpoint, [...known])
    if (initialized && encounteredKnown) break
    resource = result.next_resource
  }
  ctx.state.set(KV.feishu.initialized(thread.key), true)
}
