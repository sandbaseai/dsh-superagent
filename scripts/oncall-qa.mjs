/** Read committed trees only. Do not check out PRs, execute changed code or evaluate repository configuration. */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { performance } from 'node:perf_hooks'
import ts from 'typescript'

const start = performance.now()
const check = value => { if (!value) throw Error('invalid input') }
const git = (args, input) => execFileSync('git', ['--no-replace-objects', ...args],
  { input, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 64 * 1024 * 1024, timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'] })
const list = args => git(args).toString().split('\0').filter(Boolean)
const commit = ref => {
  check(/^[0-9a-f]{40}$/.test(ref))
  const id = git(['rev-parse', '--verify', ref + '^{commit}']).toString().trim()
  check(id === ref)
  return id
}
const source = path => path.endsWith('.css') || /\.[cm]?[jt]sx?$/.test(path) || /^scripts\/[\w-]+$/.test(path)
const test = path => /\.(spec|test)\.[cm]?[jt]sx?$/.test(path)
const endings = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js']

function graph(ref) {
  const entries = new Map()
  for (const entry of list(['ls-tree', '-rzl', ref])) {
    const [meta, ...rest] = entry.split('\t')
    const [mode, kind, id, size] = meta.split(/ +/)
    const path = rest.join('\t')
    if (!['100644', '100755'].includes(mode) || kind !== 'blob' || !source(path)) continue
    check(Number(size) <= 2 ** 21)
    entries.set(path, id)
  }
  const files = git(['cat-file', '--batch'], [...entries.values()].map(id => id + '\n').join(''))
  let offset = 0
  const callers = new Map(), scripts = new Map()
  for (const path of entries.keys()) if (/^scripts\/[^/]+$/.test(path)) scripts.set(posix.basename(path), path)
  for (const [path, oid] of entries) {
    const line = files.indexOf(10, offset)
    const [id, type, size] = files.toString('utf8', offset, line).split(' ')
    check(id === oid && type === 'blob')
    const code = files.toString('utf8', line + 1, line + 1 + Number(size))
    offset = line + 2 + Number(size)
    if (path.endsWith('.css')) continue
    const link = dependency => {
      if (!dependency || dependency === path) return
      if (!callers.has(dependency)) callers.set(dependency, new Set())
      callers.get(dependency).add(path)
    }
    if (/\.[cm]?[jt]sx?$/.test(path)) {
      for (const item of ts.preProcessFile(code, true, true).importedFiles) {
        if (!item.fileName.startsWith('.')) continue
        const base = posix.join(posix.dirname(path), item.fileName.replace(/\.css\?raw$/, '.css'))
        link(endings.map(s => base + s).find(p => entries.has(p))
          ?? (/\.jsx?$/.test(base) ? [base.replace(/\.jsx?$/, '.ts'), base.replace(/\.jsx?$/, '.tsx')].find(p => entries.has(p)) : undefined))
      }
    }
    // Also recognize literal process-script references, including join(root, 'scripts', 'oncall-fix').
    for (const m of code.matchAll(/['"`](?:[^'"`\n]*\/)?([\w.-]+)['"`]/g)) link(scripts.get(m[1]))
  }
  return { callers, entries }
}

const changed = (base, head) => list(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', base, head, '--'])

// Multi-source breadth-first walk. The ranking never uses the list of changed tests.
function rank(tree, sources) {
  const distance = new Map(sources.map(path => [path, 0]))
  const tests = new Map()
  for (const [path, depth] of distance) {
    for (const caller of tree.callers.get(path) ?? []) {
      if (test(caller)) {
        if (!tests.has(caller)) tests.set(caller, depth + 1)
      } else if (!distance.has(caller)) distance.set(caller, depth + 1)
    }
  }
  return [...tests].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : a > b ? 1 : 0))
}

const production = file => source(file) && !test(file) && !file.startsWith('tests/')
const mergesBefore = (tip, n) => git(['rev-list', '--first-parent', '--merges', '--parents', '--max-count=' + n, tip])
  .toString().trim().split('\n').filter(Boolean).map(line => {
    const [head, base] = line.split(' ')
    const files = changed(base, head)
    return { head, base, sources: files.filter(production), tests: files.filter(test) }
  })

// A prior co-edit can reorder a dependency match, never remove a test or introduce an unrelated path.
function prioritize(ranked, sources, previous) {
  const touched = new Set(sources)
  const counts = new Map()
  for (const merge of previous) {
    if (!merge.sources.some(file => touched.has(file))) continue
    for (const file of merge.tests) counts.set(file, 1 + (counts.get(file) ?? 0))
  }
  return ranked.map(([file, distance]) => ({ file, distance, priorMerges: counts.get(file) ?? 0 }))
    .sort((a, b) => b.priorMerges - a.priorMerges || a.distance - b.distance || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
}

function history(tip, count) {
  check(/^(?:[1-9][0-9]?|100)$/.test(count))
  const merges = mergesBefore(tip, Number(count) + 50)
  check(merges.length)
  const rows = []
  for (const [i, { head, base, sources, tests }] of merges.slice(0, Number(count)).entries()) {
    if (!sources.length) {
      rows.push({ base, head, skipped: 'no_scanned_source' })
      continue
    }
    const before = graph(base)
    const ranked = rank(before, sources)
    const current = new Set(list(['ls-tree', '-rz', '--name-only', head]).filter(test))
    const surviving = ranked.filter(([f]) => current.has(f))
    const predictions = prioritize(surviving, sources, merges.slice(i + 1, i + 51)).map(r => r.file)
    const expected = tests.filter(f => current.has(f) && before.entries.has(f))
    const added = tests.filter(f => current.has(f) && !before.entries.has(f))
    const missed = expected.filter(f => !predictions.includes(f))
    rows.push({ base, head, predictions, expected, added, missed, distanceOnly: surviving.map(([file]) => file),
      matched: expected.length - missed.length, firstFive: predictions.slice(0, 5).filter(f => expected.includes(f)).length,
      existing: [...current].filter(f => before.entries.has(f)).length })
  }
  return { tip, rows }
}

// Order review work by static reachability only. A mapped path has no implied runtime coverage.
function testPlan(changes, after, paths, priority) {
  const changedTests = changes.filter(test)
  const removed = changedTests.filter(file => !after.entries.has(file))
  const edited = changedTests.filter(file => after.entries.has(file))
  const byTest = new Map()
  for (const path of paths) {
    for (const file of path.tests) {
      if (!byTest.has(file)) byTest.set(file, [])
      byTest.get(file).push(path.file)
    }
  }
  const pending = new Set(paths.filter(path => path.tests.length).map(path => path.file))
  const first = []
  const select = (file, reason) => {
    const newlyMapped = (byTest.get(file) ?? []).filter(path => pending.delete(path))
    first.push({ file, reason, newlyMapped })
    byTest.delete(file)
  }
  for (const file of edited) select(file, 'changed')
  // Prefer the most as-yet unmapped paths, breaking ties by prior merges and distance.
  while (pending.size) {
    let best, gain = 0
    for (const { file } of priority) {
      const n = byTest.get(file)?.filter(path => pending.has(path)).length ?? 0
      if (n > gain) { best = file; gain = n }
    }
    if (!best) break
    select(best, 'dependency')
  }
  const remaining = priority.filter(item => byTest.has(item.file)).map(item => item.file)
  return { first, remaining, removed }
}

function impact(base, head) {
  const changes = changed(base, head)
  check(changes.length)
  const before = graph(base), after = graph(head)
  const related = new Set(), missing = [], paths = []
  for (const file of changes) {
    if (test(file) && after.entries.has(file)) related.add(file)
    if (!source(file) || test(file)) continue
    const checks = new Set(), affected = new Set()
    // Never join two halves of a dependency chain that did not coexist.
    for (const tree of [before, after]) {
      const seen = new Set([file])
      for (const name of seen) {
        for (const caller of tree.callers.get(name) ?? []) {
          if (test(caller)) {
            if (after.entries.has(caller)) checks.add(caller)
          } else if (!seen.has(caller)) {
            seen.add(caller)
            if (after.entries.has(caller)) affected.add(caller)
          }
        }
      }
    }
    if (!checks.size) missing.push(file)
    checks.forEach(path => related.add(path))
    paths.push({ file, affected: [...affected].sort(), tests: [...checks].sort() })
  }
  const sources = paths.map(p => p.file)
  const prior = new Map(rank(before, sources))
  const nearest = new Map(rank(after, sources))
  for (const [file, depth] of prior) {
    if (after.entries.has(file)) nearest.set(file, Math.min(depth, nearest.get(file) ?? Infinity))
  }
  const priority = prioritize([...nearest], sources.filter(production), mergesBefore(base, 50))
  return { base, head, changes, paths, priority, testPlan: testPlan(changes, after, paths, priority),
    suggestedTests: [...related].sort(), noMappedTest: missing,
    unscanned: changes.filter(f => !before.entries.has(f) && !after.entries.has(f)) }
}

function measure(report, input) {
  const doc = JSON.parse(readFileSync(input, 'utf8'))
  const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
  check(doc.base === report.base && doc.head === report.head && digest(doc.reviewer) && digest(doc.author) && doc.reviewer !== doc.author)
  check(Number.isSafeInteger(doc.elapsedMs) && doc.elapsedMs > 0 && Array.isArray(doc.findings))
  check(doc.costMicros === null ? doc.currency === null : Number.isSafeInteger(doc.costMicros) && doc.costMicros >= 0
    && typeof doc.currency === 'string' && /^[A-Z]{3}$/.test(doc.currency))
  const counts = { confirmed: 0, falsePositive: 0, pending: 0 }, seen = new Set()
  for (const finding of doc.findings) {
    check(report.changes.includes(finding.file) && digest(finding.evidence) && !seen.has(finding.evidence) && Object.hasOwn(counts, finding.outcome))
    check(typeof finding.outcome === 'string')
    seen.add(finding.evidence)
    counts[finding.outcome]++
  }
  return { ...counts, elapsedMs: doc.elapsedMs, costMicros: doc.costMicros, currency: doc.currency }
}

try {
  const [base, head, review, ...extra] = process.argv.slice(2)
  check(!extra.length)
  const report = base === '--history' ? history(commit(head), review) : impact(commit(base), commit(head))
  if (base !== '--history' && review) report.review = measure(report, review)
  console.log(JSON.stringify({ ...report, analysisMs: Math.ceil(performance.now() - start) }))
} catch {
  console.error('oncall-qa: expected BASE HEAD [REVIEW] or --history TIP COUNT (1-100), full local commit IDs and readable bounded trees')
  process.exitCode = 2
}
