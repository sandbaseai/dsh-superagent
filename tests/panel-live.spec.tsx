// @vitest-environment jsdom
// The live view.
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, all, tab, click, text, at } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'
import type { Activity } from '../src/executor/activity.ts'

usePanel()
it('joins the Sources, the Router and the worker slots, each lit by what it does, and says the state in one sentence', async () => {
  at({ page: 'live' })
  await mount()
  expect(tab(zh['tab.live']).getAttribute('aria-selected')).toBe('true')
  expect(all('.dt-live-card').map(card => card.getAttribute('data-state'))).toEqual(['run', 'run'])
  expect(all('.dt-live-link').every(link => link.getAttribute('data-flowing') === 'true')).toBe(true)
  // Two slots taken of three: one worker in its turn, one with only background work, and one free.
  expect(all('.dt-live-slot').map(slot => slot.getAttribute('data-state'))).toEqual(['turn', 'background', 'free'])
  expect(all('.dt-live-slot-state').map(item => item.textContent)).toEqual(['运行中 · 11 分钟', '后台任务中 · 2 个后台命令 · 11 分钟'])
  expect(text()).toContain('到达 12 · 过滤 2')
  expect(text()).toContain('2 / 3 工位')
  expect(document.querySelector('.dt-live-headline p')?.textContent)
    .toBe('Router 正在评估 1 个话题，2 个 Worker 在干活，1 个工单排队等工位，1 个工单等人处理。')
  await click('跑压测')
  expect(server.requests.some(request => request.path === 'tickets/t2')).toBe(true)
})

it('shows what each worker did last, with its subagents, tool calls and tokens, and marks a turn quiet for five minutes', async () => {
  at({ page: 'live' })
  await mount()
  expect(document.querySelector('.dt-live-activity')?.textContent)
    .toBe('bashdsh-oncall cls --topic api20 秒前有动作1 个 Subagent 在跑14 次工具调用 · 1 次出错182k tokens')
  expect(document.querySelector('.dt-live-slot[data-quiet]')).toBeNull()
  const [first, ...rest] = server.live.tickets
  const activity = { ...(first as unknown as { activity: Activity }).activity, lastAt: '2026-09-22T00:05:00Z' }
  server.live = { ...server.live, tickets: [{ ...first!, activity }, ...rest] }
  await remount()
  expect(document.querySelector('.dt-live-slot[data-quiet="true"]')).not.toBeNull()
  expect(text()).toContain('7 分钟没有动作')
})

it('shows the last day\'s slot wait and time to report, with each hour\'s Tickets and those that waited', async () => {
  at({ page: 'live' })
  await mount()
  expect(all('.dt-live-day .dt-live-big').map(item => item.textContent))
    .toEqual(['2 秒等工位 p50p95 3 分钟', '3 / 20等过工位', '4 分钟交报告 p50p95 10 分钟'])
  expect(all('.dt-live-hour')).toHaveLength(24)
  expect(all('.dt-live-hour-bar > span')).toHaveLength(2)
})

it('lists the recently ended Tickets with how each ended and how long it took, linking to each', async () => {
  at({ page: 'live' })
  await mount()
  const section = all('.dt-section').find(item => item.textContent?.startsWith(zh.liveRecentTitle))!
  expect([...section.querySelectorAll('.dt-row-meta > span:first-child')].map(item => item.textContent)).toEqual(['已完成', '人工停止'])
  expect(section.textContent).toContain('从触发到结束 3 分钟')
  expect(section.textContent).toContain('9 次工具调用96,000 tokens')
  expect(section.textContent).toContain('上游 provider 限流，已自动恢复')
  await click('#130 拼写')
  expect(server.requests.some(request => request.path === 'tickets/t9')).toBe(true)
})

it('opens the Router\'s main Session and each worker\'s Session from its card', async () => {
  at({ page: 'live' })
  await mount()
  await click(zh.liveOpenRouter)
  await click(all('.dt-live-slot button').filter(button => button.textContent === zh.liveOpenWorker)[1]!)
  expect(server.opened).toEqual(['master', 'worker-t2'])
  // A free slot has no Session to open.
  expect(all('.dt-live-slot[data-state="free"] button')).toEqual([])
})

it('traces the latest Ticket from its Trigger through the Decision to the worker, with where the time went', async () => {
  at({ page: 'live' })
  await mount()
  const steps = all('.dt-live-step').map(step => step.textContent)
  expect(steps[0]).toContain('飞书 上 ')
  expect(steps[0]).toContain('@bot 登录页又白屏了')
  expect(steps[1]).toContain('Router 判定接单（明确）：明确要求修复 · 用时 30 秒')
  expect(steps[2]).toBe('开工单「修复回归」 · 30 秒 后 Worker 开工')
  expect(steps[3]).toContain('Worker 最近报告进展：已复现，正在查 CLS 日志')
  expect(all('.dt-live-legend > span').map(item => item.textContent)).toEqual(['评估 30 秒', '等工位 30 秒', '执行 11 分钟'])
  await click(zh.liveOpenTicket)
  expect(server.requests.some(request => request.path === 'tickets/t1')).toBe(true)
})

it('turns the Router red when Evals fail and says when processing is paused', async () => {
  server.live = { ...server.live, router: { ...server.live.router, overdue: 1, unavailable: 1 },
    executor: { ...server.live.executor, paused: true }, problems: 4 }
  at({ page: 'live' })
  await mount()
  expect(all('.dt-live-card').map(card => card.getAttribute('data-state'))).toEqual(['run', 'error'])
  expect(text()).toContain(zh.livePaused)
  await click('2 个评估异常 ›')
  expect(tab(zh['tab.overview']).getAttribute('aria-selected')).toBe('true')
})

it('says when nothing is open, and shows the view in English', async () => {
  server.live = { ...server.live, tickets: [], total: 0, trace: undefined, executor: { ...server.live.executor, running: 0, queued: 0,
    person: 0 }, router: { ...server.live.router, busy: false, evaluating: [] } }
  at({ page: 'live' })
  await mount(en)
  expect(text()).toContain(en.liveNone)
  expect(document.querySelector('.dt-live-headline p')?.textContent).toBe('The Router is idle, no worker is at work.')
  expect(all('.dt-live-slot').map(slot => slot.getAttribute('data-state'))).toEqual(['free', 'free', 'free'])
  expect(all('.dt-live-link').some(link => link.getAttribute('data-flowing') === 'true')).toBe(true)
})

it('averages usage over recorded sessions only and links to the largest measured ticket', async () => {
  const recent = server.live.recent
  recent.push({ ...recent[0]!, id: 't10', title: 'Build', cost: { tokens: 104_000, tools: 5, errors: 2 } })
  at({ page: 'live' })
  await mount()
  const usage = () => document.querySelector('.dt-recent-usage')?.textContent
  for (const part of ['用量覆盖 2 / 3 单', '200,000 tokens', '平均每单 100,000 tokens', '14 次工具调用', '2 次出错']) expect(usage()).toContain(part)
  await remount(en)
  expect(usage()).toContain('Usage available for 2 / 3 tickets')
  await click('Most tokens · 104,000 · Build')
  expect(server.requests.some(request => request.path === 'tickets/t10')).toBe(true)
})

it('distinguishes missing session usage from measured zero', async () => {
  server.live.recent = [server.live.recent[1]!]
  at({ page: 'live' })
  await mount()
  expect(text()).toContain(zh.usageUnavailable)
  server.live.recent = [{ ...server.live.recent[0]!, cost: { tokens: 0, tools: 0, errors: 0 } }]
  await remount()
  expect(text()).not.toContain(zh.usageUnavailable)
  expect(document.querySelector('.dt-recent-usage')?.textContent).toContain('平均每单 0 tokens')
  expect(all('.dt-recent-usage button')).toHaveLength(0)
})

it('keeps tool-only rows visible without treating missing model usage as measured zero', async () => {
  server.live.recent[1] = { ...server.live.recent[1]!, cost: { tokens: null, tools: 4, errors: 1 } }
  at({ page: 'live' })
  await mount()
  const summary = document.querySelector('.dt-recent-usage')!.textContent
  expect(summary).toContain('用量覆盖 1 / 2 单')
  expect(summary).toContain('平均每单 96,000 tokens')
  expect(summary).toContain('9 次工具调用')
  expect(text()).toContain('4 次工具调用 · 1 次出错')
})
