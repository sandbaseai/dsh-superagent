/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { credentialText, IM_WORDS } from '../../infra/text.ts'
import { alertEnvironment } from '../../sources/feishu-incident.ts'
import { feishuKind } from '../../sources/feishu.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { workerSessionId } from '../../executor/dsh.ts'
import { ticketDomain, type Memory } from '../memory.ts'
import { memoryTool } from './main.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic' | 'settings'>
  readonly memory: Memory
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
}

const citation = z.object({ id: z.string().regex(/^ev-[a-f0-9]{24}$/), env: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/) }).strict()
const statement = z.string().trim().min(1).max(300).regex(/^(?![\s\S]*ev-[a-f0-9]{24})/i)
const statements = z.array(statement).max(6)
const assessmentSchema = z.object({
  confidence: z.enum(['high', 'medium', 'low', 'unconfirmed']),
  facts: z.array(z.object({ claim: statement, id: citation.shape.id }).strict()).max(12),
  inferences: statements, unknown: statements, unchecked: statements,
}).strict().optional()
const receipt = z.object({
  ticket: z.string(), env: z.string(), tool: z.enum(['check', 'cls', 'prom', 'kube', 'monitor', 'cdb', 'db', 'grafana']),
  queryHash: z.string().regex(/^[a-f0-9]{64}$/), resultHash: z.string().regex(/^[a-f0-9]{64}$/), at: z.number().int().positive(),
  status: z.enum(['observed', 'partial', 'empty', 'unknown']).optional(),
  truncated: z.boolean(), failed: z.literal(false).optional(), complete: z.boolean().optional(),
  samples: z.number().int().nonnegative().nullish(), series: z.number().int().nonnegative().optional(), rows: z.number().int().nonnegative().optional(),
})

/** Resolve bounded, content-addressed references before changing ticket state. Never relay raw results or local paths. */
function observations(ticket: Ticket, citations: z.infer<typeof citation>[]) {
  if (new Set(citations.map(c => c.env)).size > 1 || new Set(citations.map(c => c.id)).size !== citations.length)
    throw new Error('Use distinct evidence references from one environment.')
  return citations.map(({ id, env }) => {
    try {
      const folder = join(ticket.execution!.directory, '.oncall-evidence'), path = join(folder, id)
      if (!lstatSync(folder).isDirectory()) throw new Error()
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.size > 65536) throw new Error()
      const bytes = readFileSync(path)
      if ('ev-' + createHash('sha256').update(bytes).digest('hex').slice(0, 24) !== id) throw new Error()
      const item = receipt.parse(JSON.parse(bytes.toString('utf8')))
      if (item.ticket !== ticket.id || item.env !== env || item.at > Date.now() || item.at < Date.parse(ticket.createdAt)) throw new Error()
      const assignment = ticket.assignments.at(-1)
      const stale = item.at < Date.parse(assignment?.startedAt ?? assignment?.createdAt ?? ticket.createdAt)
      const count = item.tool === 'db' ? item.rows : item.samples
      const partial = stale || item.truncated || item.complete !== true || !count || (item.status !== undefined && item.status !== 'observed')
      return { id, env, tool: item.tool, at: item.at, partial }
    } catch {
      throw new Error('Invalid evidence reference for this ticket or environment. Cite a successful dsh-oncall result or mark the claim unconfirmed.')
    }
  })
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  const domain = ticketDomain(ticket, host.store.settings().policy.rules)
  return [
    memoryTool(host.memory, { kind: 'worker', session: workerSessionId(ticketId), ticketId, domain }, { domain }),
    readTool('Read a ticket resource page. Follow next_offset and next_resource when given.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Reply to one original human request before substantial work (see replies).',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        if (credentialText(args.text)) throw new Error('Remove credentials before replying')
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Drop an unrelated attached thread. Own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('Thread from trigger/<id>, e.g. feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report state per work and handoff.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        ...ticket.mandate.basis.scope?.alert ? {
          evidence_appendix: z.string().trim().min(1).optional().describe('For ready alerts, put the full query log here. Keep the complete handoff in summary (aim for 1600 characters): conclusion, key evidence, impact, action and uncertainties. Both form the stored report.'),
          assessment: assessmentSchema.describe('Fact IDs must cite complete evidence.'),
        } : {},
        evidence: z.array(citation).max(12).optional().describe('Ticket dsh-oncall evidenceIds and --env for high-confidence alerts.'),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github?.login ?? 'the agent GitHub account'} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        const assessment = assessmentSchema.parse(args.assessment)
        const appendix = args.evidence_appendix
        if (appendix && (args.state !== 'ready' || !args.summary.trim())) throw new Error('An evidence appendix needs a ready alert with a handoff summary.')
        const summary = appendix ? `${args.summary}\n\n${appendix}` : args.summary
        const fields = [summary, args.human_action, ...assessment?.inferences ?? [], ...assessment?.unknown ?? [],
          ...assessment?.unchecked ?? [], ...assessment?.facts.map(item => item.claim) ?? []]
        if (fields.some(text => text && credentialText(text))) throw new Error('Remove credentials before reporting')
        const evidence = observations(current, args.evidence ?? [])
        if (current.mandate.basis.scope?.alert || assessment || evidence.length) {
          if (/ev-[a-f0-9]{24}/i.test(summary)) throw new Error('Keep receipt IDs in evidence and facts, out of the summary.')
          if (evidence.length) {
            const trigger = host.resources.store.triggers.get(current.origin.triggerId)
            const config = feishuKind.schema.safeParse(host.store.settings().sources.feishu?.config)
            const scope = trigger && alertEnvironment(trigger, config.success ? config.data.incidentRules : undefined)
            if (scope?.ambiguous || scope?.environment && scope.environment !== evidence[0]!.env)
              throw new Error('Evidence reference conflicts with the alert environment. Report the uncertainty.')
          }
          const complete = new Set(evidence.filter(item => !item.partial).map(item => item.id))
          if (assessment?.facts.some(fact => !complete.has(fact.id)))
            throw new Error('Each fact needs a complete receipt in evidence. Move unsupported claims to unknown.')
          const high = /置信度[：:=\s*]*高|高置信度|confidence[：:=\s*]*high\b|\bhigh[- ]confidence\b/i.test(summary)
          if ((args.state === 'ready' && high || assessment?.confidence === 'high')
            && (!complete.size || assessment && (assessment.confidence !== 'high' || !assessment.facts.length)))
            throw new Error('A high-confidence alert conclusion needs a complete query receipt. Check the evidence or report the uncertainty.')
        }
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const report = { state: args.state, summary, ...assessment ? { assessment } : {}, ...evidence.length ? { evidence } : {},
            ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report, appendix ? args.summary : undefined)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
