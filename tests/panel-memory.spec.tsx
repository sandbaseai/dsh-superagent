// @vitest-environment jsdom
// The Memory page: notes grouped by scope, which a person adds, edits, pins and deletes; and the domain of a rule.
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, all, find, click, type, text, field } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const AT = '2026-12-03T08:00:00.000Z'
const ANCHOR = { id: 'm1', scope: 'domain:alert', kind: 'routing' as const, text: '50MB 告警挂到锚点工单', tickets: ['f321cf46aaaabbbbccccddddeeeeffff'],
  by: 'agent' as const, session: 'master', createdAt: AT, updatedAt: AT, confirmedAt: AT, active: true, expiresAt: '2026-12-10T08:00:00.000Z' }

it('lists the notes by scope with who wrote them and their usage, and shows an expired one as out of prompts', async () => {
  server.notes = [ANCHOR, { ...ANCHOR, id: 'm2', text: '旧的锚点', active: false, expiresAt: '2026-11-30T08:00:00.000Z' }]
  await mount()
  await click(zh['tab.memory'])
  expect(all('.dt-section-title .dt-mono').map(item => item.textContent)).toEqual(['global', 'domain:alert', 'domain:general'])
  expect(text()).toContain('50MB 告警挂到锚点工单')
  expect(text()).toContain(zh.memoryByAgent.replace('{session}', 'master'))
  expect(text()).toContain('f321cf46')
  expect(text()).toContain(zh.memoryUsage.replace('{notes}', '1').replace('{max}', '20').replace('{chars}', String(ANCHOR.text.length)).replace('{maxChars}', '4000'))
  expect(all('.dt-status-text').map(item => item.textContent)).toContain(zh.memoryExpired)

  // A long note wraps in its own column: the kind tag leads its first line and the status ends it.
  expect([...[...document.querySelectorAll('.dt-memory-title')].at(-1)!.children].map(child => child.className))
    .toEqual(['dt-tag', 'dt-memory-text', 'dt-status-text'])
})

it('adds a pinned note, edits it and deletes it after confirming', async () => {
  await mount()
  await click(zh['tab.memory'])
  expect(all('.dt-hint').map(item => item.textContent)).toContain(zh.memoryEmpty)
  await click(zh.memoryAdd)
  await type(field<HTMLTextAreaElement>(zh.memoryText), '对账按 UTC+8 切日')
  await type(field<HTMLInputElement>(zh.memoryTickets), 'f321cf46')
  await click(zh.memoryPin)
  await click(zh.save)
  const created = server.requests.find(request => request.method === 'POST' && request.path === 'memory')
  expect(created?.body).toEqual({ scope: 'global', kind: 'fact', text: '对账按 UTC+8 切日', tickets: ['f321cf46'], pinned: true })
  expect(text()).toContain(zh.memoryPinned)
  await click(zh.memoryEdit)
  await type(field<HTMLTextAreaElement>(zh.memoryText), '对账按 UTC+8 切日，含退款')
  await click(zh.save)
  expect(server.notes[0]).toMatchObject({ text: '对账按 UTC+8 切日，含退款', by: 'person', pinned: true })
  await click(find(zh.remove, '.dt-row-actions button'))
  expect(text()).toContain(zh.memoryDeleteConfirm)
  await click(find(zh.confirm, '.dt-modal button, [role="dialog"] button'))
  expect(server.requests.some(request => request.method === 'DELETE' && request.path === 'memory/m1')).toBe(true)
  expect(server.notes).toEqual([])
})

it('saves a new rule with its domain in the Policy', async () => {
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh.addRule)
  await type(field<HTMLInputElement>(zh.ruleName), '账单对账')
  await type(field<HTMLInputElement>(zh.ruleDomain), 'recon')
  await type(field<HTMLTextAreaElement>(zh.ruleInstruction), '每天的账单差异')
  await click(zh.save)
  expect(server.settings.policy.rules.at(-1)).toMatchObject({ name: '账单对账', domain: 'recon' })
  expect(server.settings.policy.rules[0]).not.toHaveProperty('domain')
})
