/** Tests for scripts/oncall-contest-digest against a monitor answer read from a file. */
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'oncall-contest-digest')
let root: string

const DATA = {
  generated_at: '2026-12-19T01:00:00.000Z', followers: 7637, x_bound: 5508,
  pool: { size: 7000, claimed: 5599, left: 1401, last_hour: 20, last_day: 1314 },
  claims_by_hour: [{ hour: '2026-12-19T00', n: 20 }, { hour: '2026-12-18T12', n: 138 }, { hour: '2026-12-18T11', n: 90 }],
  entries: { approved: { n: 541, users: 427 }, pending: { n: 2, users: 2 }, rejected: { n: 3, users: 3 } },
  studio_happywan: { failed: { n: 320, users: 191 }, running: { n: 26, users: 26 }, succeeded: { n: 796, users: 355 } },
  claimers: { total: 5599, any_run: 854, happywan_run: 396, entered: 419 },
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'oncall-contest-'))
  writeFileSync(join(root, 'happywan-video.json'), JSON.stringify({ code: 0, data: DATA }))
  writeFileSync(join(root, 'prod.env'), 'DESCRIPTION="x y"\nLAB_MONITOR_TOKEN=secret\n', { mode: 0o600 })
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function digest(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => execFile('python3', [SCRIPT, '--contest', 'happywan-video', '--title', 'HappyWan', '--env-file', join(root, 'prod.env'),
    '--api', `file://${root}/{}.json`, '--now', '2026-12-19T01:05:00+00:00', ...args],
  { timeout: 60_000 }, (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })))
}

type Card = { card: { header: { title: { content: string } }, body: { elements: [{ content: string }, { chart_spec: { data: [{ values: { hour: string, n: number, level: string }[] }] } }] } } }

it('builds a card with the funnel, the change since the last snapshot, and 24 hourly bars marking the busy ones', async () => {
  writeFileSync(join(root, 'state.json'), JSON.stringify({ ...DATA, generated_at: '2026-12-19T00:00:00.000Z', followers: 7600, pool: { ...DATA.pool, claimed: 5579 },
    studio_happywan: { ...DATA.studio_happywan, failed: { n: 315, users: 190 }, succeeded: { n: 790, users: 352 } } }))
  const result = await digest('--dry-run', '--state', join(root, 'state.json'))
  expect(result.code, result.stderr).toBe(0)
  const card = (JSON.parse(result.stdout) as Card).card
  expect(card.header.title.content).toBe('HappyWan 活动情况 12-19 09:05')
  const [text, chart] = card.body.elements
  expect(text.content).toContain('括号内为对比 08:00 的变化')
  expect(text.content).toContain('粉丝 **7,637**（+37）')
  expect(text.content).toContain('领到 $10 **5,599**（+20）')
  expect(text.content).toContain('累计失败率 29%')
  expect(text.content).toContain('08:00 以来结束 11 个：成功 **6** · 失败 5（成功率 55%）')
  expect(text.content).toContain('近 24 小时领取超过 120/小时：20点 138')
  const values = chart.chart_spec.data[0].values
  expect(values).toHaveLength(24)
  expect(values.at(-1)).toEqual({ hour: '09', n: 0, level: '正常' })
  expect(values.find(value => value.hour === '20')).toEqual({ hour: '20', n: 138, level: '超过 120' })
  expect(values.find(value => value.hour === '10')).toEqual({ hour: '10', n: 0, level: '正常' })
})

it('adds the recharges of coupon redeemers since Beijing midnight, and still builds the card when the query fails', async () => {
  writeFileSync(join(root, 'dsh-oncall'), `#!/usr/bin/env python3
import sys, json
open(${JSON.stringify(join(root, 'db.log'))}, 'a').write(json.dumps(sys.argv[1:]) + '\\n')
print(json.dumps({'columns': ['claimers', 'orgs', 'amount', 'today_orgs', 'today_amount'], 'rows': [['5881', '13', '180.75', '3', '30.00']]}))
`, { mode: 0o755 })
  const content = async (...args: string[]) => {
    const result = await digest('--dry-run', '--coupon-prefix', 'WAN-', '--dsh-oncall', join(root, 'dsh-oncall'), ...args)
    expect(result.code, result.stderr).toBe(0)
    return { text: (JSON.parse(result.stdout) as Card).card.body.elements[0].content, stderr: result.stderr }
  }
  expect((await content()).text).toContain('- 今日 **3** 人 · **$30.00** · 累计 13 人 · $180.75（领券 5,881 人，付费率 0.2%）')
  const [args] = readFileSync(join(root, 'db.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
  expect(args.slice(0, 3)).toEqual(['db', '--env', 'prod-sg'])
  expect(args[4]).toContain("code LIKE 'WAN-%'")
  expect(args[4]).toContain("t.succeeded_at >= '2026-12-18 16:00:00'")
  const failed = await content('--dsh-oncall', join(root, 'missing'))
  expect(failed.text).toContain('**领券用户充值**')
  expect(failed.text).toContain('- 读取失败，见服务器日志')
  expect(failed.stderr).toContain('recharges:')
  expect(await digest('--dry-run', '--coupon-prefix', "WAN'")).toMatchObject({ code: 2 })
})

it('refuses to post without a Feishu webhook and never prints the token', async () => {
  expect(await digest()).toMatchObject({ code: 2, stderr: expect.stringContaining('--webhook-file is required') })
  writeFileSync(join(root, 'hook.env'), 'CONTEST_WEBHOOK=https://example.com/hook\n')
  const result = await digest('--webhook-file', join(root, 'hook.env'))
  expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('CONTEST_WEBHOOK must be') })
  expect(result.stderr + result.stdout).not.toContain('secret')
})
