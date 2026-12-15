/** Tests for scripts/oncall-watchdog against a fake management API and a stub lark-cli. */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'oncall-watchdog')
let root: string, api: Server, url: string
let calls: string[] = []
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
type Row = { id: string; title: string; stage: string; action?: string; createdAt: string; updatedAt: string; started?: string; lastAt?: string }
let tickets: Row[] = []

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'oncall watchdog '))
  calls = []
  tickets = [
    { id: 'quick000aaaa', title: '刚开始的告警', stage: 'working', createdAt: ago(3), updatedAt: ago(3), started: ago(3) },
    { id: 'slow0000bbbb', title: '慢的告警', stage: 'working', createdAt: ago(20), updatedAt: ago(1), started: ago(20) },
    { id: 'stuck000cccc', title: '卡住的告警', stage: 'working', createdAt: ago(40), updatedAt: ago(1), started: ago(35) },
    { id: 'queue000dddd', title: '排队的告警', stage: 'working', action: 'queued', createdAt: ago(16), updatedAt: ago(16) },
    { id: 'block000eeee', title: '卡在人的告警', stage: 'person', action: 'blocked', createdAt: ago(60), updatedAt: ago(20) },
    { id: 'revw0000ffff', title: '等审阅', stage: 'person', action: 'review', createdAt: ago(60), updatedAt: ago(50) },
  ]
  api = createServer((request, response) => {
    const path = request.url!.replace('/orchestrator/api/', '')
    calls.push(`${request.method} ${path}`)
    if (request.headers['x-orchestrator-request'] !== '1') { response.writeHead(403); response.end(); return }
    response.writeHead(200, { 'content-type': 'application/json' })
    if (path === 'live') {
      response.end(JSON.stringify({ tickets: tickets.filter(ticket => ticket.started).map(ticket => ({ id: ticket.id, turn: true,
        activity: { lastAt: ticket.lastAt ?? ago(0), lastTool: { name: 'bash', detail: 'dsh-oncall cls --topic `api`' } } })) }))
      return
    }
    const stop = /^tickets\/(\w+)\/stop$/.exec(path)
    if (stop) { tickets = tickets.filter(ticket => ticket.id !== stop[1]); response.end('{"stopped":true}'); return }
    const detail = /^tickets\/(\w+)$/.exec(path)
    if (detail) {
      const ticket = tickets.find(item => item.id === detail[1])!
      response.end(JSON.stringify({ assignments: [{ id: 'a0', state: 'ended', startedAt: ago(500) }, { id: 'a1', state: 'running', startedAt: ticket.started }] }))
      return
    }
    const state = new URL(`http://x/${path}`).searchParams.get('state')
    response.end(JSON.stringify({ items: tickets.filter(ticket => ticket.stage === state), next_offset: null }))
  })
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
  writeFileSync(join(root, 'lark'), `#!/bin/sh\ncat watchdog.md >> ${JSON.stringify(join(root, 'sent.md'))}; echo '---' >> ${JSON.stringify(join(root, 'sent.md'))}\n`, { mode: 0o755 })
})
afterEach(() => { api.close(); rmSync(root, { recursive: true, force: true }) })

function watch(...extra: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => execFile('python3', [SCRIPT, '--url', url, '--chat', 'oc_ops', '--lark-cli', join(root, 'lark'),
    '--state', join(root, 'state.json'), ...extra], { timeout: 30_000 },
  (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })))
}
const sent = () => existsSync(join(root, 'sent.md')) ? readFileSync(join(root, 'sent.md'), 'utf8').split('---\n').filter(Boolean) : []

it('posts each ticket past its limit once, stops the one past the stop limit, and leaves the rest alone', async () => {
  expect((await watch('--panel-url', 'https://panel.example/dsh')).code).toBe(0)
  expect(calls).toContain('POST tickets/stuck000cccc/stop')
  expect(calls.filter(call => call.startsWith('POST'))).toHaveLength(1)
  const [message] = sent()
  expect(message).toContain('**已停止** 卡住的告警：worker 跑了 35 分钟')
  expect(message).toContain('- 慢的告警：worker 已跑 20 分钟')
  expect(message).toContain('- 排队的告警：排队等 worker 已 16 分钟')
  expect(message).toContain('- 卡在人的告警：报告卡住，已等人 20 分钟')
  expect(message).toContain('[面板](https://panel.example/dsh/)')
  expect(message).not.toContain('刚开始的告警')
  expect(message).not.toContain('等审阅')
  // Nothing new on the next run; a running ticket that then passes the stop limit is stopped and posted again.
  await watch()
  expect(sent()).toHaveLength(1)
  tickets.find(ticket => ticket.id === 'slow0000bbbb')!.started = ago(31)
  await watch()
  expect(sent()).toHaveLength(2)
  expect(sent()[1]).toContain('**已停止** 慢的告警')
  expect(JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'))).not.toHaveProperty('stuck000cccc')
})

it('says nothing when every ticket is within its limits, and changes nothing on a dry run', async () => {
  tickets = tickets.slice(0, 1)
  await watch()
  expect(sent()).toEqual([])
  tickets.push({ id: 'stuck000cccc', title: '卡住的告警', stage: 'working', createdAt: ago(40), updatedAt: ago(1), started: ago(35) })
  const dry = await watch('--dry-run')
  expect(dry.stdout).toContain('would stop: - **已停止** 卡住的告警')
  expect(calls.filter(call => call.startsWith('POST'))).toEqual([])
  expect(sent()).toEqual([])
})

it('reports a worker with no action for ten minutes once, with its last command, before its run time would warn', async () => {
  tickets = [{ id: 'quiet000gggg', title: '没动静的告警', stage: 'working', createdAt: ago(12), updatedAt: ago(12), started: ago(12),
    lastAt: ago(11) }, { id: 'busy0000hhhh', title: '一直在查的告警', stage: 'working', createdAt: ago(12), updatedAt: ago(1),
    started: ago(12), lastAt: ago(1) }]
  await watch()
  expect(sent()).toHaveLength(1)
  expect(sent()[0]).toContain('- 没动静的告警：worker 已 11 分钟没有动作，最后调用 `bash`：`dsh-oncall cls --topic api`，可能卡住了')
  expect(sent()[0]).not.toContain('一直在查的告警')
  // It only reports; nothing is stopped, and the same quiet is not posted again.
  expect(calls.filter(call => call.startsWith('POST'))).toEqual([])
  await watch()
  expect(sent()).toHaveLength(1)
  expect(await watch('--quiet-minutes', '0')).toMatchObject({ code: 2 })
})

it('refuses a non-loopback API and limits in the wrong order before reading anything', async () => {
  expect(await watch('--url', 'https://panel.example')).toMatchObject({ code: 2, stderr: expect.stringContaining('loopback') })
  expect(await watch('--warn-minutes', '30', '--stop-minutes', '20')).toMatchObject({ code: 2 })
  expect(calls).toEqual([])
})

it('inspects fixed-window repeats offline without stopping, notifying or counting refreshes and backoff', async () => {
  const folder = join(root, '.oncall-evidence')
  mkdirSync(folder)
  const add = (at: number, patch: object = {}) => {
    const raw = JSON.stringify({ ticket: 'private', tool: 'cls', env: 'test', complete: true, truncated: false,
      at, start: 1, end: 1000, topicHash: 'topic', queryHash: 'query', resultHash: 'result', ...patch })
    const id = 'ev-' + createHash('sha256').update(raw).digest('hex').slice(0, 24)
    writeFileSync(join(folder, id), raw)
    return id
  }
  add(100000)
  add(101000)
  add(102000, { resultHash: 'new' })
  add(103000)
  add(104000)
  const third = add(105000)
  add(106000)
  for (const t of [200000, 250000, 300000]) add(t)
  for (const t of [301000, 302000, 303000]) add(t, { end: 299000 })
  const result = await watch('--inspect-worker', root)
  expect(JSON.parse(result.stdout)).toEqual({ receipts: 13, cycles: [], repeated: [{ tool: 'cls', third, reads: 4 }] })
  const pair = (t: number, patch: object = {}) => {
    add(t)
    return add(t + 1000, { tool: 'prom', queryHash: 'private-metric', ...patch })
  }
  pair(400000)
  pair(402000)
  pair(404000, { resultHash: 'changed' })
  pair(406000)
  pair(408000, { failed: true })
  pair(410000)
  pair(412000, { env: 'other' })
  pair(414000)
  pair(416000, { complete: false })
  pair(418000)
  pair(420000)
  const thirdRoundEnd = pair(422000)
  pair(424000)
  const report = await watch('--inspect-worker', root)
  expect(JSON.parse(report.stdout).cycles).toEqual([{ tools: ['cls', 'prom'], thirdRoundEnd, reads: 8 }])
  expect(report.stdout).not.toContain('private')
  writeFileSync(join(folder, third), '{}')
  expect((await watch('--inspect-worker', root)).code).toBe(2)
  expect(calls).toEqual([])
  expect(sent()).toEqual([])
  expect(existsSync(join(root, 'state.json'))).toBe(false)
})

it('excludes release waits, refreshes, backoff and changed requests and never triggers the live watchdog', async () => {
  const folder = join(root, '.oncall-evidence')
  mkdirSync(folder)
  let at = 100000
  const add = (purpose: string, requestHash = 'fixed') => {
    const raw = JSON.stringify({ ticket: 'private', tool: 'prom', env: 'test', complete: true, truncated: false, purpose,
      at: ++at, start: 1, end: 1000, requestHash, queryHash: 'query', resultHash: 'result' })
    const id = 'ev-' + createHash('sha256').update(raw).digest('hex').slice(0, 24)
    writeFileSync(join(folder, id), raw)
    return id
  }
  for (const purpose of ['release', 'refresh', 'backoff', 'chart']) {
    for (let i = 0; i < 3; i++) add(purpose)
  }
  for (const hash of ['a', 'a', 'b', 'b']) add('investigate', hash)
  const silent = add('unspecified')
  const inspect = (...args: string[]) => watch('--inspect-worker', root, ...args)
  expect(JSON.parse((await inspect()).stdout)).toMatchObject({ repeated: [], cycles: [] })
  expect((await inspect('--hint-for', silent)).stdout.trim()).toBe('false')
  add('investigate')
  add('investigate')
  const third = add('investigate')
  expect((await inspect('--hint-for', third)).stdout.trim()).toBe('true')
  const fourth = add('investigate')
  for (const id of [third, fourth]) expect((await inspect('--hint-for', id)).stdout.trim()).toBe('false')
  expect((await watch('--hint-for', fourth)).code).toBe(2)
  expect(calls).toEqual([])
  expect(sent()).toEqual([])
  expect(existsSync(join(root, 'state.json'))).toBe(false)
})
