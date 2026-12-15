import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { expect, it } from 'vitest'

const scope = 'worker-before-first-report'
const start = '2026-01-01T00:00:00.000Z', end = '2026-01-15T00:00:00.000Z'
const run = (path: string, ...flags: string[]) => execFileSync('python3', ['-I', 'scripts/oncall-cost', path, ...flags], { encoding: 'utf8', stdio: 'pipe' })

it('exports only pre-report numbers and preserves unknown billing, missing sessions and error uncertainty', () => {
  const root = mkdtempSync(join(tmpdir(), 'cost-'))
  try {
    const path = join(root, 'source.sqlite'), db = new DatabaseSync(path)
    db.exec('create table ticket(id text primary key, value text)')
    const time = Date.parse(start)
    const message = (n: number) => ({ time: time + n, type: 'assistant/message', data: { usage: { inputTokens: n, outputTokens: 3 }, text: 'private' } })
    const report = { time: time + 9, type: 'tool/call', data: { name: 'orchestrator_report' } }
    const call = { time: time + 5, type: 'tool/call', data: { name: 'bash', callId: 'private-call', arguments: '{"command":"dsh-oncall cls --query private"}' } }
    const result = { time: time + 6, type: 'tool/result', data: { message: { toolCallId: 'private-call',
      content: '{"error":{"code":"private","message":"private response"}}' } } }
    const add = (id: string, events?: object[]) => {
      db.prepare('insert into ticket values(?,?)').run(id, JSON.stringify({ createdAt: start, title: 'private' }))
      if (!events) return
      const folder = join(root, 'day', 'worker-' + id)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'session.zstd'), zstdCompressSync(Buffer.from(events.map(e => JSON.stringify(e)).join('\n'))))
    }
    add('private-a', [message(1), call, result, report, message(100)])
    add('private-b', [message(2), call, report])
    add('private-c', [message(3)])
    add('private-d', [{ ...message(4), data: {} }, report])
    add('private-e')
    db.close()
    const before = readFileSync(path)
    const project = (...args: string[]) => spawnSync('python3', ['-I', 'scripts/oncall-cost-export', path, root, '--end', end, ...args], { encoding: 'utf8' })
    const raw = project()
    expect(raw.status, raw.stderr).toBe(0)
    expect(raw.stdout).not.toContain('private')
    expect(JSON.parse(raw.stdout)).toMatchObject({ messages: 4, pricedMessages: 0, currency: null, rows: [
      { costMicros: null, usage: { inputTokens: 1, outputTokens: 3, calls: 1 }, tools: { cls: { reads: 1, errors: 1, processErrors: 0, uncertain: 0 } } },
      { usage: { inputTokens: 2 }, tools: null }, ...Array(3).fill({ usage: null, tools: null }),
    ] })
    const billing = join(root, 'billing.json')
    const receipt = { ticket: 'private-a', costMicros: 0 }
    const bill = { start, end, scope, currency: 'USD', rows: [receipt] }
    writeFileSync(billing, JSON.stringify(bill))
    const charged = project('--billing', billing)
    expect(charged.stdout).not.toContain('private')
    const projection = join(root, 'projection')
    writeFileSync(projection, charged.stdout)
    expect(JSON.parse(run(projection))).toMatchObject({ baseline: { costMicros: { samples: 1, total: 0 } },
      current: { costMicros: { samples: 0, total: null } }, thresholds: { costMicros: null } })
    for (const bad of [{ scope: 'other' }, { start: end }, { rows: [receipt, receipt] },
      { rows: [{ ticket: 'private-other', costMicros: 2 }] }, { rows: [{ ...receipt, costMicros: false }] }]) {
      writeFileSync(billing, JSON.stringify({ ...bill, ...bad }))
      expect(project('--billing', billing)).toMatchObject({ status: 1, stdout: '' })
    }
    expect(readFileSync(path)).toEqual(before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('compares separate weeks, refuses sparse billing and scores only independently reviewed cost cases', () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-'))
  try {
    const path = join(root, 'projection'), labels = join(root, 'review')
    const rows = Array.from({ length: 50 }, (_, i) => ({ day: i < 25 ? 6 : 7, costMicros: i === 29 ? 500 : 100,
      usage: { inputTokens: i === 30 ? 201 : 100, outputTokens: 5, calls: 2, messages: 1 },
      tools: { cls: { reads: 2, errors: i >= 25 && i < 28 ? 2 : 0, uncertain: i < 25 ? 1 : 0, processErrors: 0 } } }))
    const project = (rows: unknown[]) => writeFileSync(path, JSON.stringify({ rows, messages: 50, pricedMessages: 0, start, end, scope, currency: 'USD' }))
    project(rows)
    const report = JSON.parse(run(path))
    expect(report.candidates).toEqual([expect.objectContaining({ ticket: 30, metric: 'inputTokens' }), expect.objectContaining({ ticket: 29, metric: 'costMicros' })])
    expect(report.toolChanges).toEqual([expect.objectContaining({ tool: 'cls', boundsSeparated: false, tickets: [25, 26, 27] })])
    expect(report).not.toHaveProperty('evaluation')
    const review = { domain: 'cost', snapshot: report.snapshot, rows: [29, 30, 31, 32].map((ticket, i) =>
      ({ ticket, source: 'settlement', metric: 'costMicros', anomaly: i < 2, evidence: String(i).repeat(64) })) }
    const assess = (extra: object) => {
      writeFileSync(labels, JSON.stringify({ ...review, ...extra }))
      return JSON.parse(run(path, '--review', labels))
    }
    expect(assess({}).evaluation).toMatchObject({ costMicros: { truePositive: 1, falseNegative: 1, falsePositive: 0, trueNegative: 2, unreviewedCandidates: 0 },
      inputTokens: { unreviewedCandidates: 1 } })
    expect(() => assess({ domain: 'alerts' })).toThrow()
    expect(() => assess({ rows: [...review.rows, ...review.rows] })).toThrow()
    project(rows.map((r, i) => i > 40 ? { ...r, costMicros: null } : r))
    expect(JSON.parse(run(path)).thresholds.costMicros).toBeNull()
    expect(() => assess({})).toThrow()
    project([{ ...rows[0], tools: { cls: { reads: 2, errors: 1, uncertain: 2, processErrors: 0 } } }])
    expect(() => run(path)).toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('splits worker usage once across assignments, labels late answers and withholds incomplete totals', () => {
  const root = mkdtempSync(join(tmpdir(), 'rounds-'))
  try {
    const path = join(root, 'source.sqlite'), db = new DatabaseSync(path)
    db.exec('create table ticket(id text primary key, value text)')
    const time = Date.parse(start), iso = (n: number) => new Date(time + n).toISOString()
    const assignments = [[0, 10], [20, 40], [30, 50]].map(([a, b]) => ({ startedAt: iso(a!), endedAt: iso(b!) }))
    db.prepare('insert into ticket values(?,?)').run('private', JSON.stringify({ ended: { at: end }, assignments }))
    db.close()
    const folder = join(root, 'day', 'worker-private')
    mkdirSync(folder, { recursive: true })
    const answer = (n: number) => ({ type: 'assistant/message', time: time + n, data: { turn: 1, usage: { inputTokens: n, outputTokens: 1 } } })
    const call = { time: time + 2, type: 'tool/call', data: { name: 'bash', arguments: '{"command":"dsh-oncall cls --query private"}' } }
    const events = [answer(1), call, call, answer(10), answer(20), answer(35), { ...answer(45), data: {} }, answer(51)]
    writeFileSync(join(folder, 'session.zstd'), zstdCompressSync(Buffer.from(events.map(e => JSON.stringify(e)).join('\n'))))
    const out = execFileSync('python3', ['-I', 'scripts/oncall-rounds', path, root], { encoding: 'utf8' })
    expect(out).not.toContain('private')
    expect(JSON.parse(out)).toMatchObject([{ tokens: null, rounds: [
      { input: 11, output: 2, repeatedCalls: 1, tailMessages: 1, tailTokens: 11 }, { input: 20 }, { input: null, missing: 1 },
    ], unattributed: { input: 86, messages: 2 } }])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('screens long contexts and incomplete investigations without exporting content or counting missing usage as zero', () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-review-'))
  try {
    const path = join(root, 'source.sqlite'), db = new DatabaseSync(path)
    db.exec('create table ticket(id text primary key, value text)')
    const time = Date.parse(start)
    const report = { summary: 'private summary', evidence: [{ id: 'private', partial: false }], assessment: { unknown: ['private'] } }
    const assignments = [{ startedAt: start, endedAt: new Date(time + 100).toISOString(), report },
      { startedAt: new Date(time + 100).toISOString(), endedAt: end }]
    const message = (inputTokens: number) => ({ time: time + 1, type: 'assistant/message', data: { usage: { inputTokens, outputTokens: 1 } } })
    for (const [id, events] of [['a', [message(375), message(500)]], ['b', [message(374), { type: 'assistant/message', time },
      { type: 'compaction/end', data: { error: 'private' } }]], ['c', []]] as const) {
      db.prepare('insert into ticket values(?,?)').run(id, JSON.stringify({ ended: { at: end }, assignments }))
      if (!events.length) continue
      const folder = join(root, 'day', 'worker-' + id)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'session.zstd'), zstdCompressSync(Buffer.from(events.map(e => JSON.stringify(e)).join('\n'))))
    }
    db.close()
    const out = execFileSync('python3', ['-I', 'scripts/oncall-rounds', path, root, '--review-window', '1000'], { encoding: 'utf8' })
    expect(out).not.toContain('private')
    expect(JSON.parse(out)).toMatchObject({ tickets: 3, measured: 1, missingSessions: 1, thresholdTokens: 375, candidates: [
      { position: 2, tokens: null, highInputs: 0, compactionFailures: 1, reasons: expect.arrayContaining(['check_usage_coverage']) },
      { position: 1, tokens: 877, highInputs: 2, highInputTokens: 875, peakInput: 500, priorEvidence: 1, priorGaps: 1,
        reasons: ['review_long_context', 'review_unresolved_checks', 'review_prior_evidence'] },
    ] })
  } finally { rmSync(root, { recursive: true, force: true }) }
})
