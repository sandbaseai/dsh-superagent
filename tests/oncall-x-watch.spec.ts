/** Tests for scripts/oncall-x-watch with a stub dsh-oncall that answers the log counts. */
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'oncall-x-watch')
let root: string

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'oncall-x-watch-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

type Out = { ok: number, failed: number, state: { since?: string, alerted?: string }, card: { card: { header: { title: { content: string } }, body: { elements: [{ content: string }] } } } | null }

async function watch(ok: number, failed: number, now: string, state: object = {}): Promise<Out> {
  writeFileSync(join(root, 'dsh-oncall'), `#!/usr/bin/env python3
import json, sys
assert sys.argv[1:5] == ['cls', '--env', 'prod-sg', '--purpose'], sys.argv
print(json.dumps({'analysis': [{'msg': 'settle: settled', 'n': '${ok}'}, {'msg': 'failover: all candidates exhausted', 'n': '${failed}'}]}))
`, { mode: 0o755 })
  writeFileSync(join(root, 'state.json'), JSON.stringify(state))
  return new Promise((resolve, reject) => execFile('python3', [SCRIPT, '--dry-run', '--state', join(root, 'state.json'), '--dsh-oncall', join(root, 'dsh-oncall'), '--now', now],
    { timeout: 60_000 }, (error, stdout, stderr) => error ? reject(new Error(stderr)) : resolve(JSON.parse(stdout) as Out)))
}

it('alerts once when every provider failed for 5 minutes, reminds hourly, and says when it is over', async () => {
  expect((await watch(12, 4, '2026-12-20T06:00:00+00:00')).card).toBeNull()
  expect((await watch(0, 2, '2026-12-20T06:00:00+00:00')).card).toBeNull()
  const first = await watch(0, 9, '2026-12-20T06:00:00+00:00')
  expect(first.card?.card.header.title.content).toBe('X 核验全部不可用')
  expect(first.card?.card.body.elements[0].content).toContain('从 **13:55** 起')
  expect((await watch(0, 9, '2026-12-20T06:30:00+00:00', first.state)).card).toBeNull()
  const again = await watch(0, 9, '2026-12-20T07:00:00+00:00', first.state)
  expect(again.card?.card.header.title.content).toBe('X 核验仍不可用')
  expect(again.card?.card.body.elements[0].content).toContain('已 1 小时 5 分钟')
  const back = await watch(3, 1, '2026-12-20T07:10:00+00:00', again.state)
  expect(back.card?.card.header.title.content).toBe('X 核验已恢复')
  expect(back.card?.card.body.elements[0].content).toContain('共持续 1 小时 15 分钟')
  expect(back.state).toEqual({})
})

it('stays quiet while nobody is checking, even during an alert', async () => {
  const first = await watch(0, 9, '2026-12-20T06:00:00+00:00')
  const idle = await watch(0, 0, '2026-12-20T06:20:00+00:00', first.state)
  expect(idle.card).toBeNull()
  expect(idle.state).toEqual(first.state)
})
