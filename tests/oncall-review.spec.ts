import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { expect, it } from 'vitest'

it('keeps the offline worksheet blind and checks independent labels before export', async () => {
  const root = mkdtempSync(join(tmpdir(), 'review-'))
  try {
    const path = join(root, 'snapshot'), out = join(root, 'review.html')
    const cases = Array.from({ length: 100 }, (_, n) => ({
      origin: [[n, 0]], attached: [], humanFollowups: n === 0 ? 1 : 0, reports: ['private-content'],
      trace: { steps: [['db', 0, 1, false, null]], observations: [n ? 'nonempty' : 'unknown'], elapsedMs: [50] },
    }))
    writeFileSync(path, JSON.stringify({ cases }))
    const args = ['-I', 'scripts/oncall-review', path, out]
    execFileSync('python3', args)
    expect(spawnSync('python3', args).status).toBe(1)
    expect(statSync(out).mode & 0o777).toBe(0o600)
    const page = readFileSync(out, 'utf8')
    expect(page).not.toContain('private-content')
    const w = new JSDOM(page, { runScripts: 'dangerously' }).window
    const finish = w.document.querySelector<HTMLButtonElement>('#finish')!
    expect(finish.disabled).toBe(true)
    const draft = w.collect()
    expect(draft.rows).toHaveLength(20)
    draft.draft = true
    for (const r of draft.rows) Object.assign(r, { decision: 'investigate', source: 'human', incident: String(r.ticket) })
    expect(() => w.restore({ ...draft, snapshot: 'wrong' })).toThrow()
    const known = draft.rows.find((r: { ticket: number }) => r.ticket === 1)
    known.cause = '0'
    w.restore(draft)
    expect(finish.disabled).toBe(true)
    known.evidence = [['db', 0, 1]]
    w.restore(draft)
    expect(finish.disabled).toBe(false)
    const other = draft.rows.find((r: { split: string }) => r.split !== known.split)
    other.incident = known.incident
    w.restore(draft)
    expect(finish.disabled).toBe(true)
    other.incident = String(other.ticket)
    w.restore(draft)
    let output!: Promise<string>
    w.URL.createObjectURL = (blob: Blob) => { output = blob.text(); return 'blob:local' }
    w.HTMLAnchorElement.prototype.click = () => {}
    finish.click()
    const labels = JSON.parse(await output)
    expect(labels.rows).toContainEqual({ ...known, incident: 1, cause: 0 })
    expect(labels.rows).toContainEqual(expect.objectContaining({ ticket: 0, cause: null, evidence: [] }))
    const expanded = join(root, 'expanded.html')
    execFileSync('python3', [...args.slice(0, -1), expanded, '--batch', '100'])
    const next = new JSDOM(readFileSync(expanded, 'utf8'), { runScripts: 'dangerously' }).window
    const blank = next.collect()
    expect(() => next.restore({ ...labels, snapshot: 'stale' })).toThrow()
    for (const change of [{ ticket: 101 }, { split: 'wrong' }, { evidence: [['db', 5, 1]] },
      { incident: true }, { source: '' }, { cause: 0, evidence: [] }]) {
      const bad = structuredClone(labels)
      Object.assign(bad.rows[19], change)
      expect(() => next.restore(bad)).toThrow()
      expect(next.collect()).toEqual(blank)
    }
    next.restore(labels)
    expect(next.collect().rows.slice(0, 20)).toEqual(draft.rows)
    expect(next.collect().rows.slice(20)).toEqual(blank.rows.slice(20))
    expect(next.document.querySelector<HTMLButtonElement>('#finish')!.disabled).toBe(true)
    expect(() => next.restore(labels)).toThrow()
    next.close()
    w.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
