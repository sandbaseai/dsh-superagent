/** Shared read boundary for the main Session and management panel. */
import { threadKey, type Ticket, type Trigger } from '../core/index.ts'
import { listedBot } from '../policy.ts'
import { feishuKind } from '../sources/feishu.ts'
import { INCIDENT_LIMIT, incidentStart, incidentTimeline } from '../sources/feishu-incident.ts'
import type { Store } from './store.ts'

export function admittedIncident(store: Pick<Store, 'settings' | 'triggers' | 'read'>, anchor: Trigger) {
  const settings = store.settings()
  const config = feishuKind.schema.safeParse(settings.sources.feishu?.config)
  if (anchor.source !== 'feishu' || anchor.actor.source !== 'feishu' || !listedBot(settings, anchor.actor)
    || !config.success || !feishuKind.scope?.(anchor, config.data).listened
    || !settings.sources.feishu?.enabled || store.triggers.disposition(anchor.id)?.filtered) return
  const history = store.read.alertHistory(anchor, incidentStart(anchor), INCIDENT_LIMIT + 1)
  return incidentTimeline(anchor, history, config.data.incidentRules)
}

/** The panel chooses the latest notice from the originating alarm thread, never a caller-supplied trigger. */
export function ticketIncident(store: Pick<Store, 'settings' | 'triggers' | 'read'>, ticket: Ticket) {
  const origin = store.triggers.get(ticket.origin.triggerId)
  if (!origin?.meta.alert || origin.human || origin.source !== 'feishu' || !origin.threads[0]
    || store.triggers.disposition(origin.id)?.filtered) return null
  let anchor = origin
  for (const input of ticket.inputs) {
    if (input.kind !== 'trigger' || input.triggerId === origin.id) continue
    const row = store.triggers.get(input.triggerId)
    if (row?.meta.alert && !row.human && row.at >= anchor.at && row.actor.id === origin.actor.id
      && row.meta.chatId === origin.meta.chatId && row.threads[0] && threadKey(row.threads[0]) === threadKey(origin.threads[0])
      && !store.triggers.disposition(row.id)?.filtered) anchor = row
  }
  const result = admittedIncident(store, anchor)
  if (!result) return null
  const { events, truncated, since, through } = result
  return { since, through, truncated, events: events.map(event => ({
    at: event.at, state: event.state, rule: event.rule, matched: event.matched,
    labels: event.labels, configured: event.configured, ambiguous: event.ambiguous, missingScope: event.missingScope,
  })) }
}
