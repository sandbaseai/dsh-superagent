/** Offline counterfactual for the Feishu screen. Ticket boundaries are fixed to the recorded history. */
import { readFileSync } from 'node:fs'
import { screenAlert } from '../src/sources/feishu-alert.ts'

const [file, baseline = '6', candidate = '6'] = process.argv.slice(2)
if (!file || ![baseline, candidate].every(value => /^\d+$/.test(value) && Number(value) <= 720)) {
  throw Error('Usage: node --experimental-strip-types scripts/oncall-replay.mjs SNAPSHOT [baseline-hours] [candidate-hours]')
}
const { histories, cases } = JSON.parse(readFileSync(file, 'utf8'))
if (!Array.isArray(histories) || !histories.length) throw Error('Expected nonempty histories from oncall-snapshot --histories')
const iso = ms => new Date(ms).toISOString()
const count = (map, key) => { map[key] = (map[key] ?? 0) + 1 }
const strata = { mismatch: [], unavailableFiring: [], unavailableRecovery: [], changed: [], stable: [] }
const report = { groups: histories.length, events: 0, windows: [+baseline, +candidate], before: {}, after: {},
  unavailable: {}, unavailableGroups: 0, firingUnavailableGroups: 0, changed: [], historicalDifferences: 0, differences: {}, changedWithHistoryMatch: 0, review: [] }
for (const [group, { events, tickets }] of histories.entries()) {
  let unavailable = false, firing = false
  for (const [index, [at, decision, recovered]] of events.entries()) {
    if (!Number.isSafeInteger(at) || typeof recovered !== 'boolean') throw Error('Invalid event')
    const trigger = { at: iso(at), meta: { alert: { status: recovered ? 'recovered' : 'firing' } } }
    // The trigger cannot see a ticket created by itself. Exclude same-millisecond starts as ambiguous.
    const visible = tickets.filter(([start]) => start < at).map(([start, end, human]) => ({
      createdAt: iso(start), origin: { triggerIds: [] },
      ended: end !== null && end <= at ? { at: iso(end), by: human ? 'human' : 'executor' } : undefined,
    }))
    const screen = hours => screenAlert(trigger, visible, Number(hours)) ?? 'assess'
    const before = screen(baseline), after = screen(candidate)
    count(report.before, before)
    count(report.after, after)
    report.events++
    if (before !== after) report.changed.push({ group, index, before, after })
    const recorded = ['alert_repeat', 'alert_analysed', 'alert_recovered'].includes(decision) ? decision : 'assess'
    const sample = { group, index, before, after }
    if (decision === 'unavailable') {
      strata[recovered ? 'unavailableRecovery' : 'unavailableFiring'].push(sample)
      count(report.unavailable, before)
      unavailable = true
      firing ||= !recovered
    } else if (before !== recorded) {
      report.historicalDifferences++
      count(report.differences, recorded + ' -> ' + before)
      strata.mismatch.push({ ...sample, recorded })
    } else if (before !== after) {
      report.changedWithHistoryMatch++
      strata.changed.push(sample)
    } else strata.stable.push(sample)
  }
  if (unavailable) report.unavailableGroups++
  if (firing) report.firingUnavailableGroups++
}
// Purposeful review queue, never a random accuracy estimate or a set of confirmed diagnoses.
const selected = new Set()
for (let round = 0; round < 4; round++) {
  for (const [reason, pool] of Object.entries(strata)) {
    const sample = pool.find(row => !selected.has(row.group))
    if (!sample) continue
    selected.add(sample.group)
    report.review.push({ reason, ...sample })
  }
}
// A separate queue for reviewing evidence availability. Never treat a follow-up or a fix as a diagnosis.
if (cases) {
  const linked = new Set()
  const pools = { human: [], fix: [], multipleTools: [], emptyOrPartial: [], singleTool: [] }
  const coverage = { tickets: cases.length, alertOrigins: 0, missingSessions: 0, withRows: 0, followups: 0, fixes: 0, observations: {} }
  for (const [ticket, row] of cases.entries()) {
    const { origin, attached, trace } = row
    for (const [group, index] of [...origin, ...attached]) {
      if (!Number.isSafeInteger(group) || !Number.isSafeInteger(index) || !histories[group]?.events[index]) throw Error('Invalid event reference')
      linked.add(group + '/' + index)
    }
    if (origin.length) coverage.alertOrigins++
    if (!trace) { coverage.missingSessions++; continue }
    if (trace.steps.length !== trace.observations.length) throw Error('Missing observation classification')
    const tools = new Set()
    for (const [i, result] of trace.observations.entries()) {
      if (!['nonempty', 'aggregate', 'empty', 'partial', 'unknown', 'error'].includes(result)) throw Error('Invalid observation')
      count(coverage.observations, result)
      if (result === 'nonempty' || result === 'aggregate') tools.add(trace.steps[i][0])
    }
    if (!origin.length) continue
    if (row.humanFollowups) coverage.followups++
    if (row.fixes?.length) coverage.fixes++
    if (tools.size) coverage.withRows++
    if (!row.reports || !trace.steps.length) continue
    const sample = { ticket, groups: [...new Set([...origin, ...attached].map(([group]) => group))], populatedTools: tools.size }
    if (row.humanFollowups) pools.human.push(sample)
    if (row.fixes?.length) pools.fix.push(sample)
    if (tools.size > 1) pools.multipleTools.push(sample)
    else if (tools.size) pools.singleTool.push(sample)
    else if (trace.observations.some(value => ['empty', 'partial', 'error'].includes(value))) pools.emptyOrPartial.push(sample)
  }
  const used = new Set(), queue = []
  for (let round = 0; round < 20 && queue.length < 20; round++) {
    for (const [reason, pool] of Object.entries(pools)) {
      const sample = pool.find(row => row.groups.every(group => !used.has(group)))
      if (!sample) continue
      sample.groups.forEach(group => used.add(group))
      queue.push({ ...sample, reason })
      if (queue.length === 20) break
    }
  }
  report.investigation = { coverage, queue,
    linkedScreenSamples: report.review.filter(row => linked.has(row.group + '/' + row.index)).length }
}
console.log(JSON.stringify(report))
