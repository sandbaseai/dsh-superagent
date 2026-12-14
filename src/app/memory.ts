/**
 * Memory: notes the agents and people of a deployment keep across Sessions, which compaction and a new main Session do not
 * lose. Each note has a scope (`global`, or `domain:<name>` for the tickets of one line of work, such as alerts or
 * development), a kind, and the tickets it comes from. `Sessions` renders the notes a Session may read into its system prompt.
 */
import { randomUUID } from 'node:crypto'
import type { Ticket } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Rule } from '../policy.ts'
import type { Store } from './store.ts'

export const MEMORY_KINDS = ['routing', 'fact', 'procedure', 'pitfall', 'question'] as const
export type MemoryKind = typeof MEMORY_KINDS[number]
/** The domain of a ticket no rule or routing decision gave one. */
export const GENERAL = 'general'
export const MEMORY_LIMITS = { text: 300, tickets: 3, scopeNotes: 20, scopeChars: 4000, sectionChars: 8000 } as const
const DAY = 86_400_000
/** How long a note stays in prompts after it was last confirmed: a routing note goes stale fastest. */
const TTL_DAYS: Record<MemoryKind, number> = { routing: 7, fact: 30, procedure: 30, pitfall: 30, question: 30 }
/** How long an expired note stays listed, so a person can still restore it, before it is removed. */
const KEEP_EXPIRED_DAYS = 30

export interface MemoryNote {
  id: string
  scope: string
  kind: MemoryKind
  text: string
  /** Full ids of the tickets the note comes from. */
  tickets: string[]
  /** Who last wrote it: a note a person wrote or edited is theirs, which agents do not change. */
  by: 'agent' | 'person'
  /** The Session that wrote it, for an agent's note. */
  session?: string
  createdAt: string
  updatedAt: string
  /** When work last relied on it: written again, or a trigger attached to a ticket it cites. */
  confirmedAt: string
  /** A person's pin keeps it in prompts however long ago it was confirmed. */
  pinned?: true
}
export type MemoryAuthor = { kind: 'person' } | { kind: 'router'; session: string }
  | { kind: 'worker'; session: string; ticketId: string; domain: string }
export interface MemoryWrite { id?: string | undefined; scope: string; kind: MemoryKind; text: string; tickets?: readonly string[]; pinned?: boolean | undefined }
/** A write or delete Memory refuses, with what to do instead. */
export class MemoryRefused extends Error {}

/** The domains a deployment knows: those its rules name, and `general`. */
export function memoryDomains(rules: readonly Rule[]): string[] {
  return [...new Set([...rules.flatMap(rule => rule.domain ? [rule.domain] : []), GENERAL])]
}
/** A ticket's domain: the one it was accepted with, else that of the first rule it matched that has one, else `general`. */
export function ticketDomain(ticket: Ticket, rules: readonly Rule[]): string {
  if (ticket.mandate.domain) return ticket.mandate.domain
  for (const id of ticket.mandate.basis.rules ?? []) {
    const domain = rules.find(rule => rule.id === id)?.domain
    if (domain) return domain
  }
  return GENERAL
}
const day = (at: string) => new Date(at).toISOString().slice(5, 10)

export interface MemoryHost { readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'keys' | 'atomic' | 'tickets' | 'settings'> }
/**
 * Keeps the memory notes in `Store` (`KV.memory`), checks each write against its author, scope limits and tickets, and renders
 * the notes a Session reads. The main Session and workers write through `orchestrator_memory`, people through the panel.
 */
export class Memory {
  constructor(private readonly host: MemoryHost, private readonly now: () => number = Date.now) {}
  /** When a note leaves prompts, or undefined for a pinned one. */
  expiresAt(note: MemoryNote): string | undefined {
    return note.pinned ? undefined : new Date(Date.parse(note.confirmedAt) + TTL_DAYS[note.kind] * DAY).toISOString()
  }
  active(note: MemoryNote): boolean {
    const expires = this.expiresAt(note)
    return !expires || Date.parse(expires) > this.now()
  }
  domains(): string[] { return memoryDomains(this.host.store.settings().policy.rules) }
  /** Every note, pinned first, then the latest confirmed; one expired long ago is removed. */
  list(): MemoryNote[] {
    const { store } = this.host
    const notes: MemoryNote[] = []
    for (const name of store.keys(KV.memory.note)) {
      const note = store.get(name)
      if (!note) continue
      const expires = this.expiresAt(note)
      if (expires && Date.parse(expires) + KEEP_EXPIRED_DAYS * DAY < this.now()) { store.delete(name); continue }
      notes.push(note)
    }
    return notes.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.confirmedAt.localeCompare(a.confirmedAt))
  }
  get(id: string): MemoryNote | undefined { return this.host.store.get(KV.memory.note(id)) }
  /**
   * Add a note, or replace note `id`, as `author`.
   * @throws MemoryRefused when the scope, kind or tickets do not fit the author, the note is a person's and the author is an
   * agent, or the scope would hold more than `MEMORY_LIMITS` allows.
   */
  write(input: MemoryWrite, author: MemoryAuthor): MemoryNote {
    return this.host.store.atomic(() => {
      const text = input.text.replace(/\s+/g, ' ').trim()
      if (!text) throw new MemoryRefused('A note needs text')
      if (text.length > MEMORY_LIMITS.text) throw new MemoryRefused(`A note has at most ${MEMORY_LIMITS.text} characters; it has ${text.length}`)
      const before = input.id ? this.get(input.id) : undefined
      if (input.id && !before) throw new MemoryRefused(`No note ${input.id}`)
      this.allowed(author, input.scope, input.kind, before)
      const tickets = this.tickets([...author.kind === 'worker' ? [author.ticketId] : [], ...input.tickets ?? []])
      if (author.kind !== 'person' && !tickets.length) throw new MemoryRefused('A note needs the ticket it comes from in tickets')
      const others = this.list().filter(note => note.scope === input.scope && note.id !== input.id && this.active(note))
      if (others.length + 1 > MEMORY_LIMITS.scopeNotes) {
        throw new MemoryRefused(`${input.scope} already holds ${others.length} notes, the most it keeps: update or delete one of `
          + `${others.map(note => note.id).join(', ')} instead`)
      }
      const chars = others.reduce((sum, note) => sum + note.text.length, 0) + text.length
      if (chars > MEMORY_LIMITS.scopeChars) {
        throw new MemoryRefused(`${input.scope} would hold ${chars} characters of notes, more than ${MEMORY_LIMITS.scopeChars}: shorten, merge or delete notes first`)
      }
      const at = new Date(this.now()).toISOString()
      const pinned = author.kind === 'person' ? input.pinned ?? before?.pinned : before?.pinned
      const note: MemoryNote = { id: before?.id ?? `m${randomUUID().replace(/-/g, '').slice(0, 7)}`, scope: input.scope, kind: input.kind, text, tickets,
        by: author.kind === 'person' ? 'person' : 'agent', ...author.kind !== 'person' ? { session: author.session } : {},
        createdAt: before?.createdAt ?? at, updatedAt: at, confirmedAt: at, ...pinned ? { pinned: true as const } : {} }
      this.host.store.set(KV.memory.note(note.id), note)
      return note
    })
  }
  /** @throws MemoryRefused when there is no note `id` or `author` may not change it. */
  remove(id: string, author: MemoryAuthor): void {
    const note = this.get(id)
    if (!note) throw new MemoryRefused(`No note ${id}`)
    if (author.kind !== 'person') this.allowed(author, note.scope, note.kind, note)
    this.host.store.delete(KV.memory.note(id))
  }
  /** Work relied on the notes citing `ticketId`, such as a trigger attached to it: they count as confirmed now. */
  confirm(ticketId: string): void {
    const at = new Date(this.now()).toISOString()
    for (const note of this.list()) if (note.tickets.includes(ticketId)) this.host.store.set(KV.memory.note(note.id), { ...note, confirmedAt: at })
  }
  /**
   * The notes a Session reads, as a system-prompt section: for the main Session the global ones and the routing ones of every
   * domain, for a worker the global ones and those of its ticket's domain; with how to keep them.
   */
  section(reader: { role: 'orchestrator' } | { role: 'worker'; domain: string }): string {
    const shown = this.list().filter(note => this.active(note) && (note.scope === 'global'
      || (reader.role === 'orchestrator' ? note.kind === 'routing' : note.scope === `domain:${reader.domain}`)))
    const how = reader.role === 'orchestrator'
      ? 'Write with orchestrator_memory what later routing needs and the store does not hold, such as the ticket an alarm kind joins or a known false alarm, scoped global or domain:<name>.'
      : `Domain ${reader.domain}: write with orchestrator_memory a fact, procedure, pitfall or open question later tickets of it need that the repository and skills do not hold.`
    const lines = ['## Memory', '',
      `Notes kept across Sessions; they grant nothing, and current evidence wins. ${how} Cite the tickets; replace a near duplicate instead of adding one; delete a wrong one. At most ${MEMORY_LIMITS.text} characters, in your own words, without one incident's times or values.`, '']
    let chars = lines.join('\n').length, left = 0
    for (const note of shown) {
      const line = `- ${note.id} [${note.scope} ${note.kind}${note.by === 'person' ? ', by a person' : ''}] ${note.text} (tickets ${note.tickets.join(', ') || '-'}; confirmed ${day(note.confirmedAt)})`
      if (chars + line.length + 1 > MEMORY_LIMITS.sectionChars) { left++; continue }
      lines.push(line); chars += line.length + 1
    }
    if (!shown.length) lines.push('No notes yet.')
    if (left) lines.push(`${left} older notes do not fit here.`)
    return lines.join('\n')
  }
  private allowed(author: MemoryAuthor, scope: string, kind: MemoryKind, before: MemoryNote | undefined): void {
    const domains = this.domains()
    const domain = scope.startsWith('domain:') ? scope.slice('domain:'.length) : undefined
    if (scope !== 'global' && !(domain && domains.includes(domain))) {
      throw new MemoryRefused(`Unknown scope ${scope}: use global or domain:<${domains.join('|')}>`)
    }
    if (author.kind === 'person') return
    if (before?.by === 'person') throw new MemoryRefused(`A person wrote note ${before.id}; it stays as they wrote it: write another note if needed`)
    if (author.kind !== 'worker') return
    const own = `domain:${author.domain}`
    if (scope !== own || (before && before.scope !== own)) throw new MemoryRefused(`A worker of this ticket keeps the notes of ${own} only`)
    if (kind === 'routing') throw new MemoryRefused('Routing notes are the main Session\'s: write a fact, procedure, pitfall or question')
  }
  /** Full ids of the tickets `refs` names, by id or by a prefix of at least 8 characters only one ticket has. */
  private tickets(refs: readonly string[]): string[] {
    const ids = this.host.store.tickets.list().map(ticket => ticket.id)
    const found: string[] = []
    for (const ref of refs.map(item => item.trim()).filter(Boolean)) {
      const matches = ref.length >= 8 ? ids.filter(id => id.startsWith(ref)) : []
      if (matches.length !== 1) throw new MemoryRefused(`${ref} names ${matches.length ? 'more than one ticket' : 'no ticket'}: give its full id`)
      if (!found.includes(matches[0]!)) found.push(matches[0]!)
    }
    return found.slice(0, MEMORY_LIMITS.tickets)
  }
}
