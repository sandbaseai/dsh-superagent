import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('maps both committed trees without running code and separates measured, unknown and unreviewed results', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'qa-repo-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const write = (path: string, value: string) => writeFileSync(join(cwd, path), value)
  const commit = () => {
    git('add', '.')
    git('-c', 'user.email=review@example.invalid', '-c', 'user.name=QA', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '--quiet', '--object-format=sha1')
    for (const dir of ['tests', 'src', 'scripts']) mkdirSync(join(cwd, dir))
    write('src/old.ts', 'export const old = 1')
    write('src/entry.ts', "export * from './old.js'")
    write('src/theme.css', 'body {}')
    write('tests/deleted.spec.ts', "import '../src/old.ts'")
    write('tests/theme.spec.ts', "import '../src/theme.css?raw'")
    write('tests/view.spec.ts', "import '../src/entry.ts'")
    write('tests/direct.spec.ts', "import '../src/old.ts'")
    write('tests/worker.spec.ts', "const run = join('scripts', 'worker')")
    write('scripts/worker', 'print("private")')
    const base = commit()
    unlinkSync(join(cwd, 'src/old.ts'))
    unlinkSync(join(cwd, 'tests/deleted.spec.ts'))
    write('src/theme.css', 'body { color: red }')
    write('tests/extra.spec.ts', 'export {}')
    write('src/new.ts', "throw Error('never execute private data')")
    write('src/entry.ts', "export * from './new.ts'")
    write('scripts/worker', 'raise Exception()')
    write('scripts/unknown', 'pass')
    write('README.md', 'unscanned')
    const head = commit()
    write('tests/worker.spec.ts', 'dirty file')
    const script = join(import.meta.dirname, '..', 'scripts', 'oncall-qa.mjs')
    const run = (...args: string[]) => spawnSync(process.execPath, [script, base, head, ...args], { cwd, encoding: 'utf8' })
    const raw = run()
    expect(raw.status, raw.stderr).toBe(0)
    expect(raw.stdout).not.toContain('private')
    const report = JSON.parse(raw.stdout)
    expect(report).toMatchObject({ base, head, noMappedTest: ['scripts/unknown'], unscanned: ['README.md'],
      suggestedTests: ['tests/direct.spec.ts', 'tests/extra.spec.ts', 'tests/theme.spec.ts', 'tests/view.spec.ts', 'tests/worker.spec.ts'] })
    expect(report.testPlan).toEqual({ first: [
      { file: 'tests/extra.spec.ts', reason: 'changed', newlyMapped: [] },
      { file: 'tests/view.spec.ts', reason: 'dependency', newlyMapped: ['src/entry.ts', 'src/new.ts', 'src/old.ts'] },
      { file: 'tests/theme.spec.ts', reason: 'dependency', newlyMapped: ['src/theme.css'] },
      { file: 'tests/worker.spec.ts', reason: 'dependency', newlyMapped: ['scripts/worker'] },
    ], remaining: ['tests/direct.spec.ts'], removed: ['tests/deleted.spec.ts'] })
    expect(report.paths).toContainEqual({ file: 'src/old.ts', affected: ['src/entry.ts'], tests: ['tests/direct.spec.ts', 'tests/view.spec.ts'] })
    expect(report.paths).toContainEqual({ file: 'src/new.ts', affected: ['src/entry.ts'], tests: ['tests/view.spec.ts'] })
    expect(report.review).toBeUndefined()
    const doc = { base, head, author: 'a'.repeat(64), reviewer: 'b'.repeat(64), elapsedMs: 230, costMicros: null, currency: null,
      findings: ['confirmed', 'falsePositive', 'pending'].map((outcome, i) => ({ outcome, evidence: String(i).repeat(64), file: 'src/new.ts' })) }
    const assess = (changes: object) => { write('review.json', JSON.stringify({ ...doc, ...changes })); return run('review.json') }
    expect(JSON.parse(assess({}).stdout).review).toEqual({ confirmed: 1, falsePositive: 1, pending: 1, elapsedMs: 230, costMicros: null, currency: null })
    expect(JSON.parse(assess({ costMicros: 0, currency: 'USD' }).stdout).review.costMicros).toBe(0)
    for (const changes of [{ head: base }, { reviewer: doc.author }, { costMicros: -1 }, { findings: [...doc.findings, ...doc.findings] }]) {
      expect(assess(changes).status).toBe(2)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 15000)

it('ranks by earlier merges only and never learns the test changes of the merge being scored', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'qa-history-'))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=review@example.invalid', '-c', 'user.name=QA',
    '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()
  const write = (file: string, content: string) => writeFileSync(join(cwd, file), content)
  const script = join(import.meta.dirname, '..', 'scripts', 'oncall-qa.mjs')
  const scan = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' }))
  const merge = (branch: string, test: string) => {
    git('checkout', '-qb', branch)
    write('impl.ts', 'export const value = ' + JSON.stringify(branch))
    write(test, "import './impl.ts'\n// " + branch)
    git('add', '.')
    git('commit', '-qm', branch)
    git('checkout', '-q', 'main')
    git('merge', '-q', '--no-ff', '-m', branch, branch)
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '--quiet', '--initial-branch=main', '--object-format=sha1')
    write('impl.ts', 'export const value = 0')
    for (const name of ['a', 'z']) write(name + '.spec.ts', "import './impl.ts'")
    git('add', '.')
    git('commit', '-qm', 'initial')
    const first = merge('first', 'z.spec.ts')
    const second = merge('second', 'a.spec.ts')
    const third = merge('third', 'new.spec.ts')
    const history = scan('--history', third, '3')
    expect(history.rows[2]).toMatchObject({ head: first, predictions: ['a.spec.ts', 'z.spec.ts'], expected: ['z.spec.ts'] })
    expect(history.rows[1]).toMatchObject({ head: second, predictions: ['z.spec.ts', 'a.spec.ts'], expected: ['a.spec.ts'] })
    expect(history.rows[0]).toMatchObject({ head: third, added: ['new.spec.ts'], expected: [], predictions: ['a.spec.ts', 'z.spec.ts'] })
    expect(scan('--history', second, '1').rows[0]).toEqual(history.rows[1])
    expect(scan(first, second).testPlan).toEqual({
      first: [{ file: 'a.spec.ts', reason: 'changed', newlyMapped: ['impl.ts'] }], remaining: ['z.spec.ts'], removed: [],
    })
    expect(scan(first, second).priority).toEqual([{ file: 'z.spec.ts', distance: 1, priorMerges: 1 },
      { file: 'a.spec.ts', distance: 1, priorMerges: 0 }])
    expect(spawnSync(process.execPath, [script, '--history', third, '101'], { cwd }).status).toBe(2)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 15000)
