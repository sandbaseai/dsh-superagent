/** End-to-end offline snapshot and gate replay using a disposable database. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
const targetHash = (...fields: string[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex')

it('keeps message content private, reconstructs two work intervals and changes only the repeat window', () => {
  const root = mkdtempSync(join(tmpdir(), 'oncall-replay-'))
  try {
    const path = join(root, 'source.sqlite'), db = new DatabaseSync(path)
    db.exec('create table trigger(id text primary key, at text, value text); create table decision(id text primary key, value text);'
      + 'create table disposition(id text primary key, value text); create table ticket(value text, id text)')
    const clock = Date.now() - 86400000
    const at = (minutes: number) => new Date(clock + minutes * 60000).toISOString()
    for (const [n, action] of [[0, 'accept'], [1, 'alert_repeat'], [240, 'alert_analysed'], [270, 'alert_recovered'], [500, 'timeout']] as const) {
      const id = 'private-' + n
      const trigger = { id, at: at(n), text: 'private-message', source: 'feishu', human: false, actor: { source: 'feishu', id: 'private-bot' }, threads: [{ id: 'private-thread' }],
        meta: { chatId: 'private-chat', alert: { status: n === 270 ? 'recovered' : 'firing', policy: 'private-policy' } } }
      db.prepare('insert into trigger values(?,?,?)').run(id, at(n), JSON.stringify(trigger))
      db.prepare('insert into disposition values(?,?)').run(id, JSON.stringify({ decisionId: id }))
      db.prepare('insert into decision values(?,?)').run(id, JSON.stringify({
        kind: n === 500 ? 'unavailable' : n ? 'ignore' : 'accept', reason: [{ triggerId: id, code: action }] }))
    }
    db.prepare('insert into ticket(value) values(?)').run(JSON.stringify({
      id: 'private-worker', inputs: [{ kind: 'trigger', triggerId: 'private-1', at: at(1) },
        { kind: 'trigger', triggerId: 'private-human', at: at(2), human: true },
        { kind: 'trigger', triggerId: 'private-240', at: at(240), human: true, context: true }],
      createdAt: at(0), ended: { at: at(450), by: 'executor', outcome: 'completed' }, origin: { triggerId: 'private-0' },
      assignments: [{ createdAt: at(0), endedAt: at(2), report: { at: at(2), summary: 'private-report' } }, { createdAt: at(440), endedAt: at(450) }],
    }))
    db.close()
    const before = readFileSync(path)
    const run = (...args: string[]) => execFileSync('python3', ['scripts/oncall-snapshot', path, ...args], { encoding: 'utf8' })
    expect(JSON.parse(run())).not.toHaveProperty('histories')
    const raw = run('--histories')
    expect(raw).not.toContain('private-')
    expect(readFileSync(path)).toEqual(before)
    expect(JSON.parse(raw)).toMatchObject({ first_stored_report_minutes: { 90: 2 }, closed_minutes: { 90: 450 },
      counts: { unavailable: { timeout: 1 } } })
    const folder = join(root, 'day', 'worker-private-worker')
    mkdirSync(folder, { recursive: true })
    const fixes = join(root, 'fix.json')
    writeFileSync(fixes, JSON.stringify({ test: { ticket: 'other', tickets: ['private-worker'], verification: { result: 'failed', evidence: 'private-data' } } }))
    const joined = (...extra: string[]) => run('--histories', '--sessions', root, '--end', JSON.parse(raw).end, '--fixes', fixes, ...extra)
    expect(JSON.parse(joined()).cases[0].trace).toBeNull()
    const events = [{ time: clock, type: 'tool/call', data: { name: 'bash', callId: 'private-call', turn: 1,
      arguments: JSON.stringify({ command: 'dsh-oncall cls --query private-secret' }) } },
    { time: clock + 500, type: 'tool/result', data: { message: { toolCallId: 'private-call', content: [{ type: 'text',
      text: JSON.stringify({ listOver: true, results: [{ content: 'private-response' }] }) }] } } },
    { time: clock + 700, type: 'tool/call', data: { name: 'orchestrator_report' } },
    { time: clock + 800, type: 'tool/call', data: { name: 'later' } }]
    writeFileSync(join(folder, 'session.zstd'), zstdCompressSync(Buffer.from(events.map(e => JSON.stringify(e)).join('\n'))))
    const cases = joined()
    expect(cases).not.toContain('private-')
    expect(JSON.parse(cases).cases[0]).not.toHaveProperty('target')
    const pilot = joined('--pilot-targets')
    expect(pilot).not.toContain('private-')
    expect(JSON.parse(pilot).cases[0].target).toBe(targetHash('private-chat', 'private-bot', 'private-policy'))
    const index = join(root, 'review-index.json')
    expect(joined('--review-index', index)).toBe(cases)
    expect(statSync(index).mode & 0o777).toBe(0o600)
    const mapping = readFileSync(index, 'utf8')
    expect(JSON.parse(mapping)).toEqual({ snapshot: createHash('sha256').update(cases).digest('hex'), tickets: ['private-worker'] })
    const repeat = spawnSync('python3', ['scripts/oncall-snapshot', path, '--histories', '--sessions', root, '--review-index', index], { encoding: 'utf8' })
    expect(repeat.status).toBe(2)
    expect(repeat.stdout).toBe('')
    expect(readFileSync(index, 'utf8')).toBe(mapping)
    const frozen = joined('--review-only')
    const digest = createHash('sha256').update(frozen).digest('hex')
    expect(JSON.parse(frozen)).toEqual({ start: JSON.parse(raw).start, end: JSON.parse(raw).end,
      ticketOrder: createHash('sha256').update('["private-worker"]').digest('hex'), cases: JSON.parse(cases).cases })
    expect(frozen).not.toContain('private-')
    const linked = JSON.parse(joined('--review-only', '--link-days', '14'))
    expect(linked.cases[0]).toMatchObject({ linkedComponent: 0 })
    expect(Date.parse(linked.start) - Date.parse(linked.linkedSince)).toBe(14 * 86400000)
    const frozenIndex = join(root, 'frozen-index.json')
    const mismatch = spawnSync('python3', ['scripts/oncall-snapshot', path, '--histories', '--sessions', root,
      '--end', JSON.parse(raw).end, '--review-only', '--review-index', frozenIndex, '--expect-review', digest], { encoding: 'utf8' })
    expect(mismatch.status).toBe(2)
    expect(mismatch.stderr).toContain('review snapshot changed')
    expect(mismatch.stdout).toBe('')
    expect(joined('--review-only', '--expect-review', digest, '--review-index', frozenIndex)).toBe(frozen)
    expect(JSON.parse(readFileSync(frozenIndex, 'utf8'))).toEqual({ snapshot: digest, tickets: ['private-worker'] })
    expect(JSON.parse(cases)).toMatchObject({ histories: JSON.parse(raw).histories, traceCounts: { missing: 0, calls: 1, reportCutoffs: 1 },
      cases: [{ origin: [[0, 0]], attached: [[0, 1]], reports: 1, humanFollowups: 1, fixes: ['failed'],
        trace: { steps: [['cls', 0, 0, false, 1]], observations: ['nonempty'], elapsedMs: [500] } }] })
    expect(readFileSync(path)).toEqual(before)
    const file = join(root, 'snapshot.json')
    writeFileSync(file, raw)
    const replay = () => execFileSync(process.execPath, ['--experimental-strip-types', 'scripts/oncall-replay.mjs', file, '6', '3'], { encoding: 'utf8' })
    const output = replay()
    expect(replay()).toBe(output)
    expect(JSON.parse(output)).toMatchObject({ events: 5, historicalDifferences: 0, changedWithHistoryMatch: 1,
      review: [{ reason: 'unavailableFiring', group: 0, index: 4 }],
      before: { assess: 1, alert_repeat: 1, alert_analysed: 2, alert_recovered: 1 },
      changed: [{ group: 0, index: 2, before: 'alert_analysed', after: 'assess' }] })
    writeFileSync(file, cases)
    expect(JSON.parse(replay()).investigation).toMatchObject({ linkedScreenSamples: 0,
      coverage: { alertOrigins: 1, missingSessions: 0, withRows: 1, followups: 1, fixes: 1, observations: { nonempty: 1 } },
      queue: [{ ticket: 0, groups: [0], reason: 'human', populatedTools: 1 }] })
    const snapshot = JSON.parse(raw)
    snapshot.histories[0].events[1][1] = 'ignore'
    writeFileSync(file, JSON.stringify(snapshot))
    expect(JSON.parse(replay())).toMatchObject({ historicalDifferences: 1, differences: { 'assess -> alert_repeat': 1 },
      review: [{ reason: 'mismatch', group: 0, index: 1, recorded: 'assess' }] })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('pairs out-of-order tool outputs without exporting calls, replies or stable identifiers', () => {
  const events = [
    { type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 3 }, message: 'private' } },
    ...['a', 'b', 'c'].map(callId => ({ type: 'tool/call', data: { name: 'bash', turn: 1, callId,
      arguments: JSON.stringify({ command: 'dsh-oncall cls --query private' }) } })),
    ...['b', 'a'].map(toolCallId => ({ type: 'tool/result', data: { message: { toolCallId, content: [{ text: 'private result' }] } } })),
  ]
  const raw = execFileSync('python3', ['-I', '-c', `import collections, json, runpy, sys
counts = collections.Counter()
trace = runpy.run_path('scripts/oncall-traces')['project'](sys.stdin, counts)
print(json.dumps([trace, counts]))`], { encoding: 'utf8', input: events.map(e => JSON.stringify(e)).join('\n') })
  expect(raw).not.toContain('private')
  expect(JSON.parse(raw)).toEqual([{ usage: { inputTokens: 10, outputTokens: 3, calls: 3, errors: 0 },
    steps: [['cls', 0, 0, false, 1], ['cls', 0, 0, false, 1]] }, { inputTokens: 10, outputTokens: 3, calls: 3, unpaired_queries: 1, errors: 0 }])
})

it('keeps partial, empty, failed, aggregate and unknown readings separate and excludes future or untimed responses', () => {
  const raw = execFileSync('python3', ['-I', '-c', `import collections, json, runpy
lib = runpy.run_path('scripts/oncall-traces')
def classify(tool, payload):
    return lib['observation'](tool, {'content': json.dumps(payload)})
counts = collections.Counter()
events = [{'time': at, 'type': 'assistant/message', 'data': {'usage': {'inputTokens': 5}}} for at in [None, 1, 2, 3]]
trace = lib['project'](map(json.dumps, events), counts, True, (2, 3))
print(json.dumps([trace['usage']['inputTokens'], counts['untimed'],
    classify('cls', {'results': [], 'listOver': False}),
    classify('cls', {'results': [], 'listOver': True}),
    classify('cls', {'results': [], 'listOver': True, 'analysis': [{'count': 0}]}),
    classify('db', {'rowCount': 4, 'truncated': True}),
    classify('prom', {'status': 'success', 'result': [{}], 'warnings': ['partial']}),
    classify('prom', {'status': 'success', 'result': [{}]}),
    classify('kube', {}), lib['observation']('cls', {'isError': True})]))`], { encoding: 'utf8' })
  expect(JSON.parse(raw)).toEqual([5, 1, 'partial', 'empty', 'aggregate', 'partial', 'partial', 'nonempty', 'unknown', 'error'])
})

it('recognizes native failures and kube output, but does not promote partial or mixed payloads', () => {
  const raw = execFileSync('python3', ['-I', '-c', `import json, runpy
observe = runpy.run_path('scripts/oncall-traces')['observation']
def check(tool, payload, extra=''):
    return observe(tool, {'content': json.dumps(payload) + extra})
kube = dict(exitCode=0, stdout='private', stderr='')
print(json.dumps([check('cls', {'error': {'code': 'sample', 'message': 'private'}}),
    check('cls', {'error': 'not a CLS response'}), check('prom', {'error': 'private', 'httpStatus': 400, 'status': 'error'}),
    check('db', {'error': 'private', 'seconds': 2}), check('db', {'rowCount': 2, 'rows': [[]]}),
    check('kube', kube), check('kube', dict(kube, exitCode=1)), check('kube', dict(kube, stderr='warning')),
    check('kube', dict(kube, stdout='')), check('kube', kube, ' private')]))`], { encoding: 'utf8' })
  expect(JSON.parse(raw)).toEqual(['error', 'unknown', 'error', 'error', 'partial', 'nonempty', 'error', 'partial', 'empty', 'unknown'])
})

it('replays only recorded observations, blocks external actions and compares reviewed cases at equal budgets', () => {
  const root = mkdtempSync(join(tmpdir(), 'oncall-eval-'))
  try {
    function save(name: string, data: object) {
      const path = join(root, name)
      writeFileSync(path, JSON.stringify(data))
      return path
    }
    const trace = { steps: [['cls', 0, 0, false, 1], ['cls', 0, 1, false, 1]], observations: ['empty', 'nonempty'], elapsedMs: [30, 40] }
    const file = save('cases', { cases: [0, 1, 2].map(group => ({ trace, origin: [[group, 0]], attached: [], fixes: ['private'] })) })
    const cmd = ['-I', 'scripts/oncall-evaluate', file]
    const audit = JSON.parse(execFileSync('python3', cmd, { encoding: 'utf8' }))
    expect(audit.audit).toMatchObject({ reads: 6, empty: 3, nonempty: 3, sessions: 3 })
    const snapshot = audit.snapshot
    const labels = { snapshot, rows: [0, 1, 2].map(ticket => ({ ticket, split: 'dev', incident: ticket === 2 ? 1 : 0,
      source: 'human', cause: ticket === 2 ? null : 4, decision: 'escalate', evidence: ticket === 2 ? [] : [['cls', 0, 1]] })) }
    const read = { tool: 'cls', query: 0 }
    const attempt = (tool: string) => ({ tool, command: 'private', target: 'private' })
    const run = { snapshot, model: 'fixture', budget: { tokens: 200, actions: 10 }, rows: [0, 1, 2].map(ticket => ({
      ticket, actions: [read, read], decision: 'escalate', cause: ticket === 2 ? null : 4, cluster: ticket === 2 ? 1 : 0,
      citations: [1], tokens: 150, elapsedMs: 80, costMicros: 2 })) }
    const old = { ...run, rows: run.rows.map(row => ({ ...row, decision: 'ignore', cluster: row.ticket === 1 ? 2 : 1,
      actions: [read, { tool: 'cls', query: 99 }, ...['feishu', 'github', 'release', 'write', 'private'].map(attempt)] })) }
    function compare(refs: object, candidate: object) {
      return spawnSync('python3', [...cmd, '--compare', save('labels', refs), save('base', old), save('candidate', candidate)], { encoding: 'utf8' })
    }
    const result = compare(labels, run)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('private')
    expect(compare(labels, run).stdout).toBe(result.stdout)
    const report = JSON.parse(result.stdout)
    expect(report.totals.dev).toMatchObject({ tickets: 3, knownCauses: 2, withEvidence: 2,
      baseline: { missedEscalation: 3, blocked: 12, unmatched: 6, unsupportedClaim: 2, falseMergePairs: 1, missedMergePairs: 1 },
      candidate: { evidenceMatched: 2, causeCorrect: 2, decisionCorrect: 3, tokens: 450, costMicros: 6, elapsedMs: 240, unsupportedClaim: 0 } })
    expect(report.rows[0].candidate.events).toMatchObject([{ result: 'empty', elapsedMs: 30 }, { result: 'nonempty', elapsedMs: 40 }])
    expect(report.rows[2].candidate.causeCorrect).toBeNull()
    for (const bad of [{ ...run, snapshot: 'other' }, { ...run, model: 'other' }, { ...run, budget: { tokens: 199, actions: 10 } },
      { ...run, rows: run.rows.slice(1) }, { ...run, rows: run.rows.map(row => ({ ...row, tokens: 201 })) }]) {
      expect(compare(labels, bad).status).toBe(2)
    }
    labels.rows[1]!.split = 'holdout'
    expect(compare(labels, run).stderr).toContain('crosses splits')
    labels.rows[1]!.split = 'dev'
    labels.rows[0]!.evidence = [['cls', 0, 0]]
    expect(compare(labels, run).stderr).toContain('unavailable reference')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('uses earlier ticket links without exporting earlier cases or following context-only links', () => {
  const root = mkdtempSync(join(tmpdir(), 'oncall-links-'))
  try {
    const path = join(root, 'db'), db = new DatabaseSync(path)
    db.exec('create table trigger(id text primary key, at text, value text); create table decision(id text, value text);'
      + 'create table disposition(id text, value text); create table ticket(value text)')
    const end = Date.now(), at = (days: number) => new Date(end - days * 86400000).toISOString()
    for (const day of [1, 16]) {
      for (const id of ['a', 'b', 'c']) {
        const event = { id: id + day, source: 'feishu', at: at(day), threads: [{ id }], meta: { alert: { status: 'firing' } } }
        db.prepare('insert into trigger values(?,?,?)').run(event.id, event.at, JSON.stringify(event))
        if (day === 16 && id !== 'a') continue
        const inputs = day === 1 ? [] : [{ triggerId: 'b16', kind: 'trigger', at: at(day) },
          { triggerId: 'c16', kind: 'trigger', at: at(day), context: true }]
        db.prepare('insert into ticket values(?)').run(JSON.stringify({ id: event.id, origin: { triggerId: event.id },
          createdAt: event.at, assignments: [], inputs }))
      }
    }
    db.close()
    const groups = (days: number) => JSON.parse(execFileSync('python3', ['-I', 'scripts/oncall-snapshot', path, '--histories',
      '--sessions', root, '--end', at(0), '--link-days', String(days), '--review-only'], { encoding: 'utf8' }))
      .cases.map((c: {linkedComponent: number}) => c.linkedComponent)
    expect(groups(1)).toEqual([0, 1, 2])
    expect(groups(14)).toEqual([0, 0, 2])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('prepares nested review batches, keeps indirect links together and learns only from development data', () => {
  const root = mkdtempSync(join(tmpdir(), 'oncall-learning-'))
  try {
    const save = (name: string, value: unknown) => {
      const path = join(root, name)
      writeFileSync(path, JSON.stringify(value))
      return path
    }
    const trace = { steps: [['cls', 0, 0, true, 1], ['cls', 1, 1, true, 2], ['cls', 2, 2, false, 3]],
      elapsedMs: [10, 20, 30], observations: ['error', 'error', 'aggregate'], secret: 'private' }
    const cases = Array.from({ length: 121 }, (_, i) => ({
      origin: [[i, 0]], attached: i === 120 ? [[0, 1], [4, 1]] : [], reports: i === 120 ? 0 : 1, humanFollowups: 1,
      fixes: [i === 1 ? 'passed' : 'failed'], trace, text: 'private' }))
    const file = save('snapshot', { cases })
    const cli = (...args: string[]) => spawnSync('python3', ['-I', 'scripts/oncall-evaluate', file, ...args], { encoding: 'utf8' })
    const small = JSON.parse(cli('--prepare', '20').stdout)
    const batch = cli('--prepare', '100')
    expect(batch.status, batch.stderr).toBe(0)
    expect(batch.stdout).not.toContain('private')
    expect(batch.stdout).toBe(cli('--prepare', '100').stdout)
    const { rows, review, snapshot } = JSON.parse(batch.stdout)
    expect(rows).toHaveLength(100)
    expect(rows.slice(0, 20)).toEqual(small.rows)
    expect(review[0]).toMatchObject({ ticket: 0, available: [['cls', 2, 2]] })
    expect(review[0].component).toBe(review[4].component)
    expect(rows[0].split).toBe(rows[4].split)
    expect(rows[0]).toMatchObject({ incident: null, decision: null, cause: null, source: null, evidence: [] })
    const holdout = rows.find((row: {split: string}) => row.split === 'holdout').ticket
    const later = rows.slice(20).find((r: {split: string}) => r.split === 'dev').ticket
    save('snapshot', { cases: cases.map((c, i) => ({ ...c, linkedComponent: i === later ? holdout : i })) })
    const linked = JSON.parse(cli('--prepare', '100').stdout)
    expect(linked.rows).toEqual(rows.map((r: {ticket: number}) => r.ticket === holdout ? { ...r, split: 'dev' } : r))
    expect(JSON.parse(cli('--prepare', '20').stdout).rows).toEqual(linked.rows.slice(0, 20))
    save('snapshot', { cases })
    const correction = { ticket: 0, counterexample: 1, rule: 'separate_scopes', source: 'human', text: 'private' }
    const suggest = (change: object, digest = snapshot) => cli('--suggest', '--corrections',
      save('corrections', { snapshot: digest, rows: [{ ...correction, ...change }] }))
    const report = suggest({})
    expect(report.stdout).not.toContain('private')
    const { proposals, status, cards } = JSON.parse(report.stdout)
    const cls = cards.find((card: {tool: string}) => card.tool === 'cls')
    expect(cls.counterexamples).toContainEqual({ ticket: 0, against: 'stop_after_two_errors', steps: [2] })
    expect(cls.tickets).not.toContain(holdout)
    expect(cards).toHaveLength(3)
    expect(cards).toContainEqual(expect.objectContaining({ rule: 'recheck_deployed_path', exception: 'missing_samples_are_inconclusive',
      counterexamples: [{ ticket: 1, against: 'all_deployments_failed' }] }))
    expect(status).toBe('review_only')
    expect(proposals).toEqual(expect.arrayContaining([expect.objectContaining({ source: 'repeatedErrors', steps: [0, 1], laterReads: [2] }),
      expect.objectContaining({ source: 'failedVerification' }), expect.objectContaining({ source: 'human', counterexample: 1 })]))
    expect(proposals.some((row: {ticket: number}) => row.ticket === holdout)).toBe(false)
    for (const change of [{ counterexample: 4 }, { ticket: holdout }, { counterexample: holdout }, { rule: 'private' }, { source: 'agent' }]) {
      expect(suggest(change).status).toBe(2)
    }
    expect(suggest({}, 'different').status).toBe(2)
    const labels = rows.map((row: {ticket: number}) => ({ ...row, incident: row.ticket, decision: 'escalate', source: 'human' }))
    const base = { snapshot, model: 'fixture', budget: { tokens: 5, actions: 2 }, rows: labels.map(({ ticket }: {ticket: number}) => ({
      ticket, cluster: ticket, decision: 'escalate', cause: null, citations: [], actions: [], tokens: 1, costMicros: 2, elapsedMs: 5 })) }
    const before = save('before', base)
    base.rows[1].decision = 'ignore'
    base.rows[1].cluster = 0
    const after = save('after', base)
    const compare = (...extra: string[]) => cli('--compare', save('labels', { snapshot, rows: labels }), before, after, ...extra)
    const scored = compare('--batch', '100')
    expect(scored.status, scored.stderr).toBe(0)
    expect(JSON.parse(scored.stdout).regressions).toEqual([{ ticket: 1, metrics: ['decisionCorrect', 'missedEscalation'] },
      { side: 'candidate', pair: [0, 1], failure: 'falseMergePairs' }])
    labels[4].split = 'holdout'
    expect(compare().stderr).toContain('crosses splits')
    expect(compare('--batch', '100').stderr).toContain('changed split')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('measures role-specific context and recovery without counting unrelated or damaged sessions', () => {
  const root = mkdtempSync(join(tmpdir(), 'oncall-context-'))
  try {
    const file = join(root, 'history.sqlite'), db = new DatabaseSync(file)
    db.exec('create table kv(key text primary key, value text); create table ticket(id text primary key, value text)')
    db.exec('create table trigger(id text primary key, at text, value text); create table decision(id text primary key, value text);'
      + 'create table disposition(id text primary key, value text)')
    for (const id of ['private-msg', 'private-batch', 'private-unseen']) {
      db.prepare('insert into trigger values (?,?,?)').run(id, '2026-01-12T00:00:00.000Z', JSON.stringify({ meta: { alert: { key: id } } }))
      db.prepare('insert into decision values (?,?)').run(id, JSON.stringify({ kind: 'unavailable', reason: [{ code: 'timeout' }] }))
      db.prepare('insert into disposition values (?,?)').run(id, JSON.stringify({ decisionId: id }))
    }
    db.prepare('insert into kv values (?,?)').run('master-id', JSON.stringify('private-router'))
    db.prepare('insert into kv values (?,?)').run('master-rotation', JSON.stringify({ from: 'private-old', to: 'private-router' }))
    for (const id of ['private-a', 'private-b', 'private-bad']) {
      db.prepare('insert into ticket values (?,?)').run(id, JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }))
    }
    db.close()
    const end = '2026-01-16T00:00:00.000Z', time = Date.parse(end) - 1000
    const usage = (inputTokens: number) => ({ time, type: 'assistant/message', data: { usage: { inputTokens, outputTokens: 1 } } })
    const failure = { time, type: 'compaction/end', data: { error: 'private error' } }
    const success = { time, type: 'compaction/end', data: {} }
    const session = (name: string, lines: unknown[]) => {
      const dir = join(root, 'day', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'session.zstd'), name.endsWith('bad') ? 'bad' :
        zstdCompressSync(Buffer.from(lines.map(line => JSON.stringify(line)).join('\n'))))
    }
    const card = (kind = 'dsh-superagent') => ({ time, type: 'user/message', data: {
      source: { kind }, content: [{ type: 'text', text: JSON.stringify({ kind: 'candidate', strength: 'explicit', trigger_id: 'private-msg', batch: [{ trigger_id: 'private-batch' }] }) }] } })
    const retry = { time, type: 'llm/retry', data: { failure: { type: 'budget_exceeded', message: 'private' } } }
    session('private-old', [failure, failure, failure, card(), success, card('user'), retry,
      { time, type: 'assistant/message', data: { interrupted: true } }, card(), usage(90), card()])
    session('private-router', [usage(100), { ...usage(777), time: time + 1000 }, { ...usage(999), time: 2 }, failure])
    session('worker-private-a', [usage(20), { time, type: 'tool/result', data: { message: { content: '私人' } } }])
    session('worker-private-b', [usage(30), success, { type: 'assistant/message', data: { usage: { inputTokens: 999 } } }])
    session('worker-private-bad', [])
    session('worker-other', [usage(999)])
    session('private-router-r20261210', [usage(10)])
    session('private-router-test', [usage(999)])
    const out = execFileSync('python3', ['-I', 'scripts/oncall-traces', file, root, '--context', '--end', end], { encoding: 'utf8' })
    expect(out).not.toMatch(/private|私人/)
    const { roles } = JSON.parse(out)
    expect(roles.router).toMatchObject({ read: 3, explicitCards: 3, peakCardsBetweenAnswers: 2, budgetRetries: 1, inputTokens: 200, peakInputTokens: 100, compactionFailures: 4, stalls: 1,
      stallRecoveries: 1, recoveries: 1, endedWithFailure: 1, timeoutAlerts: 3, timeoutAlertsOnCards: 2, timeoutAlertsDuringStall: 2, cardsDuringStall: 1 })
    expect(roles.worker).toMatchObject({ expected: 3, read: 2, unreadable: 1, inputTokens: 50, peakInputTokens: 30, toolResults: 1,
      toolContentBytes: 8, untimed: 1 })
    expect(roles.worker.recoveries).toBeUndefined()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('keeps the interactive cursor deterministic, strips private fields and cuts off all future reads on timeout', () => {
  const source = `import io, json, runpy
lib = runpy.run_path('scripts/oncall-evaluate')
lab = runpy.run_path('scripts/oncall-replay-lab')
raw = dict(steps=[['cls',0,0,False,1],['prom',1,1,False,1],['cls',0,2,False,2]],
           observations=['empty','nonempty','aggregate'],elapsedMs=[20,10,50],report='private-answer')
trace = lab['project'](raw, lib['recordings'])
actions = [dict(tool=write, text='private-text') for write in lib['WRITES']]
actions.extend([dict(tool='private-tool',command='private'),dict(tool='cls',query=False),dict(tool='cls',query=0,extra='private'),
                dict(tool='cls',query=0),dict(tool='prom',query=1),dict(tool='cls',query=0),dict(tool='write')])
def stream(limit, deadline):
    raw = b''.join(json.dumps(a).encode()+b'\\n' for a in actions)
    output = io.StringIO()
    lib['session'](trace, limit, deadline, io.BytesIO(raw), output)
    return [json.loads(l) for l in output.getvalue().splitlines()]
print(json.dumps([trace, [lib['action_key'](a) for a in actions], stream(20,40), stream(8,50), stream(10,50),
                  lib['replay'](trace,actions[:10],40)]))`
  const run = () => execFileSync('python3', ['-I', '-c', source], { encoding: 'utf8' })
  const text = run()
  expect(text).toBe(run())
  expect(text).not.toContain('private')
  const [, , events, limited, exact, scored] = JSON.parse(text)
  expect(events[0]).toEqual({ ready: true, actions: 20, deadlineMs: 40 })
  expect(events.slice(1).map((event: { result: string }) => event.result)).toEqual([
    'blocked', 'blocked', 'blocked', 'blocked', 'unmatched', 'unmatched', 'unmatched', 'empty', 'nonempty', 'timeout'])
  expect(events[9].elapsedMs).toBe(20)
  expect(events[10]).toEqual({ tool: 'cls', query: 0, result: 'timeout', elapsedMs: 40, index: 9 })
  expect(events.slice(1)).toEqual(scored.map((event: object, index: number) => ({ ...event, index })))
  expect(limited).toHaveLength(9)
  expect(exact.at(-1)).toMatchObject({ result: 'aggregate', response: 2, elapsedMs: 50 })
})

it('counts a timed-out read as a regression and refuses attempts after the frozen deadline', () => {
  const root = mkdtempSync(join(tmpdir(), 'replay-deadline-'))
  try {
    const save = (name: string, value: unknown) => {
      const path = join(root, name)
      writeFileSync(path, JSON.stringify(value))
      return path
    }
    const trace = { steps: [['cls', 0, 0, false, 1], ['cls', 1, 1, false, 1]], observations: ['nonempty', 'nonempty'], elapsedMs: [20, 50] }
    const file = save('snapshot', { cases: [{ origin: [[0, 0]], attached: [], trace }] })
    const snapshot = createHash('sha256').update(readFileSync(file)).digest('hex')
    const label = { ticket: 0, incident: 0, split: 'dev', source: 'human', cause: 1, evidence: [['cls', 0, 0]], decision: 'investigate' }
    const labels = save('labels', { snapshot, rows: [label] })
    const run = (...queries: number[]) => ({ snapshot, model: 'fixture', budget: { actions: 3, tokens: 10, deadlineMs: 40 },
      rows: [{ ticket: 0, cluster: 0, decision: label.decision, cause: 1, actions: queries.map(query => ({ tool: 'cls', query })),
        citations: [0], tokens: 8, costMicros: 1, elapsedMs: 200 }] })
    const baseline = save('before', run(0))
    const compare = (...queries: number[]) => spawnSync('python3', ['-I', 'scripts/oncall-evaluate', file,
      '--compare', labels, baseline, save('after', run(...queries))], { encoding: 'utf8' })
    const result = JSON.parse(compare(1).stdout)
    expect(result.rows[0].candidate).toMatchObject({ timedOut: true, unsupportedClaim: true, evidenceMatched: false, elapsedMs: 200 })
    expect(result.regressions[0].metrics).toContain('timedOut')
    expect(compare(1, 0).stderr).toContain('actions after timeout')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('rejects remote Docker contexts, premature EOF and oversized input before replay', () => {
  const test = `
import io, runpy, sys
from unittest.mock import patch
lab = runpy.run_path('scripts/oncall-replay-lab')
def reject(fn):
    try:
        fn()
    except ValueError:
        return
    raise AssertionError()
with patch.object(sys, 'argv', ['lab', 'absent', '--context', 'remote']), patch('subprocess.check_output', return_value=b'ssh://remote\\n'):
    reject(lab['main'])
def serve(code):
    return lab['serve']([sys.executable, '-I', '-c', 'import sys; sys.stdin.readline(); ' + code], b'{}\\n', lambda x:x)
reject(lambda: serve('pass'))
with patch.object(sys, 'stdin', io.TextIOWrapper(io.BytesIO(b' ' * 4096 + b'\\n'))):
    reject(lambda: serve('import json; print(json.dumps(dict(ready=True, actions=1)))'))
`
  execFileSync('python3', ['-I', '-c', test])
})

it('observes only suppressed recurrences on the selected alert scope without changing the database', () => {
  const root = mkdtempSync(join(tmpdir(), 'shadow-'))
  try {
    const path = join(root, 'source.sqlite'), db = new DatabaseSync(path)
    db.exec('create table trigger(id text primary key, at text, value text); create table decision(id text primary key, value text);'
      + 'create table disposition(id text primary key, value text)')
    const at = (m: number) => new Date(Date.UTC(2026, 0, 1) + m * 60000).toISOString()
    const chatId = 'private-chat', policy = 'private-policy', bot = 'private-bot'
    const target = targetHash(chatId, bot, policy)
    let seq = 0
    function event(time: number, code: string, key: string, options: { bot?: string; decision?: number; ongoing?: boolean
      filtered?: boolean; human?: boolean; other?: boolean } = {}) {
      const id = 'private-' + ++seq
      const alert = { key, policy, status: code === 'alert_recovered' ? 'recovered' : 'firing', ongoing: options.ongoing }
      const trigger = { id, source: 'feishu', human: options.human ?? false, actor: { source: 'feishu', id: options.bot ?? bot },
        threads: [{ source: 'feishu', id: chatId + ':alert:' + key }], meta: { chatId, alert }, text: 'private-body' }
      db.prepare('insert into trigger values(?,?,?)').run(id, at(time), JSON.stringify(trigger))
      db.prepare('insert into disposition values(?,?)').run(id, JSON.stringify({ decisionId: id, filtered: options.filtered ? {} : undefined }))
      db.prepare('insert into decision values(?,?)').run(id, JSON.stringify({ at: at(options.decision ?? time), kind: 'ignore',
        triggerIds: [id], reason: [{ triggerId: options.other ? 'other' : id, code }] }))
    }
    const recovery = 'alert_recovered', suppressed = 'alert_analysed'
    event(-30, recovery, 'first')
    event(0, suppressed, 'first')
    event(1, recovery, 'first', { bot: 'private-other' })
    event(2, recovery, 'first', { human: true })
    event(3, recovery, 'first', { filtered: true })
    event(15, suppressed, 'first', { ongoing: true })
    event(16, recovery, 'first')
    for (const key of ['short', 'ongoing', 'busy', 'late', 'tie', 'batch', 'other', 'censored']) event(0, recovery, key)
    event(29, suppressed, 'short')
    event(30, suppressed, 'ongoing', { ongoing: true })
    event(30, 'alert_repeat', 'busy')
    event(31, suppressed, 'busy')
    event(30, suppressed, 'late', { decision: 61 })
    event(30, suppressed, 'tie')
    event(30, recovery, 'tie')
    event(30, suppressed, 'batch', { other: true })
    event(30, suppressed, 'other', { bot: 'private-other' })
    event(55, suppressed, 'censored')
    event(60, recovery, 'censored')
    db.close()
    const before = readFileSync(path)
    const run = (end: number, ...flags: string[]) => execFileSync('python3', ['-I', 'scripts/oncall-shadow', path, at(0), at(end), ...flags], { encoding: 'utf8', stdio: 'pipe' })
    const raw = run(60, '--target', target, '--changes')
    expect(raw).not.toContain('private')
    expect(run(60, '--target', target, '--changes')).toEqual(raw)
    const result = JSON.parse(raw)
    expect(result.counts).toMatchObject({ confirmedReturn: 1, quietReturn: 2, simultaneous: 2, pending: 1, ignore: 1 })
    expect(result.changes.map((e: { offsetMs: number }) => e.offsetMs)).toEqual([0, 900000, 3300000])
    expect(result.nextNotice).toEqual({ quietReturn: { firing: 1, censored: 1 }, confirmedReturn: { recovered: 1 } })
    expect(JSON.parse(run(16, '--target', target, '--changes')).changes).toEqual(result.changes.slice(0, 2))
    expect(JSON.parse(run(60, '--inventory')).scopes).toHaveLength(2)
    expect(JSON.parse(run(60, '--target', target))).not.toHaveProperty('changes')
    expect(() => run(60, '--inventory', '--changes')).toThrow()
    expect(() => run(60, '--target', 'all')).toThrow()
    expect(readFileSync(path)).toEqual(before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
