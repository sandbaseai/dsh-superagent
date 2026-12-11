import { expect, it } from 'vitest'
import { GENERAL, MEMORY_LIMITS, Memory, MemoryRefused, memoryDomains, ticketDomain, type MemoryAuthor } from '../src/app/memory.ts'
import type { Ticket } from '../src/core/index.ts'
import type { Rule } from '../src/policy.ts'

const RULES: Rule[] = [{ id: 'tencent-alert', name: 'Alerts', enabled: true, instruction: 'x', domain: 'alert' },
  { id: 'copy', name: 'Copy', enabled: true, instruction: 'y' }, { id: 'bills', name: 'Bills', enabled: false, instruction: 'z', domain: 'recon' }]
const ALERT = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', OTHER = 'a1b2c3d4ffff0000ffff0000ffff0000', DEV = 'dddd0000dddd0000dddd0000dddd0000'
const ticket = (id: string, mandate: Partial<Ticket['mandate']> = {}) => ({ id, mandate: { basis: {}, ...mandate } }) as unknown as Ticket

function setup(start = Date.parse('2026-12-04T00:00:00Z')) {
  const kv = new Map<string, unknown>()
  let now = start
  const store = {
    get: (name: string) => kv.get(name), set: (name: string, value: unknown) => { kv.set(name, value) }, delete: (name: string) => { kv.delete(name) },
    keys: (family: { prefix: string }) => [...kv.keys()].filter(name => name.startsWith(family.prefix)),
    atomic: <T>(run: () => T) => run(),
    tickets: { list: () => [ticket(ALERT), ticket(OTHER), ticket(DEV)] },
    settings: () => ({ policy: { rules: RULES } }),
  }
  const memory = new Memory({ store: store as never }, () => now)
  return { memory, kv, advance: (days: number) => { now += days * 86_400_000 } }
}
const ROUTER: MemoryAuthor = { kind: 'router', session: 'master' }
const WORKER: MemoryAuthor = { kind: 'worker', session: `worker-${ALERT}`, ticketId: ALERT, domain: 'alert' }
const refused = (run: () => unknown) => { try { run() } catch (error) { if (error instanceof MemoryRefused) return error.message; throw error } return undefined }

it('knows the domains its rules name, disabled ones too, and gives a ticket the one it was accepted with or its first rule\'s', () => {
  expect(memoryDomains(RULES)).toEqual(['alert', 'recon', GENERAL])
  expect(ticketDomain(ticket(ALERT, { domain: 'dev' }), RULES)).toBe('dev')
  expect(ticketDomain(ticket(ALERT, { basis: { rules: ['copy', 'tencent-alert'] } as never }), RULES)).toBe('alert')
  expect(ticketDomain(ticket(ALERT), RULES)).toBe(GENERAL)
})

it('writes a note with its tickets resolved to full ids, and replaces it in place', () => {
  const { memory, advance } = setup()
  const note = memory.write({ scope: 'domain:alert', kind: 'routing', text: '  GeminiImageRequestTooLarge\n is the 50MB limit: attach to the anchor ', tickets: ['a1b2c3d4e5'] }, ROUTER)
  expect(note).toMatchObject({ scope: 'domain:alert', kind: 'routing', text: 'GeminiImageRequestTooLarge is the 50MB limit: attach to the anchor', tickets: [ALERT], by: 'agent', session: 'master' })
  expect(note.id).toMatch(/^m[0-9a-f]{7}$/)
  advance(1)
  const again = memory.write({ id: note.id, scope: 'domain:alert', kind: 'routing', text: 'Same, still', tickets: [ALERT] }, ROUTER)
  expect(again).toMatchObject({ id: note.id, createdAt: note.createdAt, text: 'Same, still' })
  expect(again.confirmedAt > note.confirmedAt).toBe(true)
  expect(memory.list()).toHaveLength(1)
})

it('refuses an unknown scope, an ambiguous or unknown ticket, an agent note without a ticket, and text over the limit', () => {
  const { memory } = setup()
  expect(refused(() => memory.write({ scope: 'domain:billing', kind: 'fact', text: 'x', tickets: [ALERT] }, ROUTER))).toMatch(/Unknown scope.*alert\|recon\|general/)
  expect(refused(() => memory.write({ scope: 'global', kind: 'fact', text: 'x', tickets: ['a1b2c3d4'] }, ROUTER))).toMatch(/more than one ticket/)
  expect(refused(() => memory.write({ scope: 'global', kind: 'fact', text: 'x', tickets: ['a1b2'] }, ROUTER))).toMatch(/no ticket/)
  expect(refused(() => memory.write({ scope: 'global', kind: 'fact', text: 'x' }, ROUTER))).toMatch(/needs the ticket/)
  expect(refused(() => memory.write({ scope: 'global', kind: 'fact', text: 'x'.repeat(MEMORY_LIMITS.text + 1), tickets: [ALERT] }, ROUTER)))
    .toMatch(/at most 300/)
  // A person needs no ticket.
  expect(memory.write({ scope: 'global', kind: 'fact', text: 'x' }, { kind: 'person' })).toMatchObject({ by: 'person', tickets: [] })
})

it('lets a worker keep only its own domain\'s notes, not routing ones, always citing its ticket', () => {
  const { memory } = setup()
  expect(memory.write({ scope: 'domain:alert', kind: 'pitfall', text: 'The prod-sg prom query hits the series limit over 6 h' }, WORKER))
    .toMatchObject({ tickets: [ALERT], session: `worker-${ALERT}` })
  expect(refused(() => memory.write({ scope: 'global', kind: 'fact', text: 'x' }, WORKER))).toMatch(/domain:alert only/)
  expect(refused(() => memory.write({ scope: 'domain:alert', kind: 'routing', text: 'x' }, WORKER))).toMatch(/main Session/)
  const dev = memory.write({ scope: 'domain:recon', kind: 'fact', text: 'Bills cut at UTC+8', tickets: [DEV] }, ROUTER)
  expect(refused(() => memory.write({ id: dev.id, scope: 'domain:alert', kind: 'fact', text: 'moved' }, WORKER))).toMatch(/domain:alert only/)
  expect(refused(() => memory.remove(dev.id, WORKER))).toMatch(/domain:alert only/)
})

it('keeps a person\'s note as they wrote it, and only a person pins', () => {
  const { memory } = setup()
  const theirs = memory.write({ scope: 'domain:alert', kind: 'fact', text: 'Theirs', pinned: true }, { kind: 'person' })
  expect(theirs.pinned).toBe(true)
  expect(refused(() => memory.write({ id: theirs.id, scope: 'domain:alert', kind: 'fact', text: 'Mine', tickets: [ALERT] }, ROUTER))).toMatch(/A person wrote/)
  expect(refused(() => memory.remove(theirs.id, WORKER))).toMatch(/A person wrote/)
  const mine = memory.write({ scope: 'global', kind: 'fact', text: 'Mine', tickets: [ALERT], pinned: true }, ROUTER)
  expect(mine.pinned).toBeUndefined()
  memory.remove(theirs.id, { kind: 'person' })
  expect(memory.get(theirs.id)).toBeUndefined()
})

it('caps each scope by notes and characters, counting only those still in prompts', () => {
  const { memory, advance } = setup()
  for (let index = 0; index < MEMORY_LIMITS.scopeNotes; index++) memory.write({ scope: 'domain:alert', kind: 'routing', text: `note ${index}`, tickets: [ALERT] }, ROUTER)
  expect(refused(() => memory.write({ scope: 'domain:alert', kind: 'fact', text: 'one more', tickets: [ALERT] }, ROUTER))).toMatch(/already holds 20 notes.*update or delete one of m/)
  // Another scope has its own room, and expired notes leave room again.
  expect(memory.write({ scope: 'global', kind: 'fact', text: 'elsewhere', tickets: [ALERT] }, ROUTER).scope).toBe('global')
  advance(8)
  expect(memory.write({ scope: 'domain:alert', kind: 'fact', text: 'one more', tickets: [ALERT] }, ROUTER).text).toBe('one more')
  const long = 'y'.repeat(MEMORY_LIMITS.text)
  for (let index = 0; index < 13; index++) memory.write({ scope: 'domain:recon', kind: 'fact', text: long.slice(index), tickets: [DEV] }, ROUTER)
  expect(refused(() => memory.write({ scope: 'domain:recon', kind: 'fact', text: long, tickets: [DEV] }, ROUTER))).toMatch(/more than 4000/)
})

it('expires a routing note after 7 days unconfirmed and others after 30, confirms those citing a ticket, and removes long-expired ones', () => {
  const { memory, advance, kv } = setup()
  const routing = memory.write({ scope: 'domain:alert', kind: 'routing', text: 'Anchor', tickets: [ALERT] }, ROUTER)
  const fact = memory.write({ scope: 'domain:alert', kind: 'fact', text: 'Fact', tickets: [OTHER] }, ROUTER)
  const pinned = memory.write({ scope: 'global', kind: 'routing', text: 'Pinned', pinned: true }, { kind: 'person' })
  advance(6); memory.confirm(ALERT); advance(6)
  expect(memory.list().map(note => [note.id, memory.active(note)])).toEqual(expect.arrayContaining([[routing.id, true], [fact.id, true], [pinned.id, true]]))
  advance(2)
  expect(memory.active(memory.get(routing.id)!)).toBe(false)
  expect(memory.expiresAt(memory.get(pinned.id)!)).toBeUndefined()
  advance(20)
  expect(memory.active(memory.get(fact.id)!)).toBe(false)
  // Listed for 30 more days after it expired so a person can restore it, then removed.
  expect(memory.list()).toHaveLength(3)
  advance(31)
  expect(memory.list().map(note => note.id)).toEqual([pinned.id])
  expect(kv.has(`memory:${routing.id}`)).toBe(false)
})

it('renders the global and routing notes for the main Session and the global and own-domain ones for a worker, within the budget', () => {
  const { memory, advance } = setup()
  memory.write({ scope: 'global', kind: 'pitfall', text: 'Replies over 100 words are refused', tickets: [ALERT] }, ROUTER)
  memory.write({ scope: 'domain:alert', kind: 'routing', text: 'Attach 50MB alarms to the anchor', tickets: [ALERT] }, ROUTER)
  memory.write({ scope: 'domain:alert', kind: 'fact', text: 'pandatk 4K comes as 2K', tickets: [OTHER] }, ROUTER)
  memory.write({ scope: 'domain:recon', kind: 'fact', text: 'Bills cut at UTC+8', tickets: [DEV] }, ROUTER)
  memory.write({ scope: 'domain:alert', kind: 'routing', text: 'Stale anchor', tickets: [OTHER] }, ROUTER)
  // A week on, a trigger attached to ALERT confirms the notes citing it; the routing one citing only OTHER has expired.
  advance(8); memory.confirm(ALERT)
  const router = memory.section({ role: 'orchestrator' })
  expect(router).toMatch(/^## Memory\n\nNotes kept across Sessions/)
  expect(router).toContain('Replies over 100 words')
  expect(router).toContain('Attach 50MB alarms')
  expect(router).not.toContain('pandatk')
  expect(router).not.toContain('Bills')
  expect(router).not.toContain('Stale anchor')
  expect(router).toContain(`(tickets ${ALERT}; confirmed 12-12)`)
  const worker = memory.section({ role: 'worker', domain: 'alert' })
  expect(worker).toContain('Domain alert:')
  expect(worker).toContain('pandatk 4K comes as 2K')
  expect(worker).toContain('Replies over 100 words')
  expect(worker).not.toContain('Bills')
  expect(memory.section({ role: 'worker', domain: 'dev' })).not.toContain('pandatk')
  expect(setup().memory.section({ role: 'orchestrator' })).toMatch(/No notes yet\.$/)
})

it('leaves out of the section the notes past its character budget, saying how many', () => {
  const { memory } = setup()
  for (const scope of ['global', 'domain:alert', 'domain:recon'] as const) {
    for (let index = 0; index < 13; index++) memory.write({ scope, kind: 'routing', text: `${scope} ${index} ${'z'.repeat(280)}`, tickets: [ALERT] }, ROUTER)
  }
  const section = memory.section({ role: 'orchestrator' })
  expect(section.length).toBeLessThanOrEqual(MEMORY_LIMITS.sectionChars + 60)
  expect(section).toMatch(/\n\d+ older notes do not fit here\.$/)
})
