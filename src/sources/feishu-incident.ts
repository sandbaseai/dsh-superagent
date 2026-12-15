/** Read-only investigation hints. No inferred relationship changes a Thread, Mandate, delivery or screening decision. */
import type { Trigger } from '../core/model.ts'
import type { FeishuConfig } from './feishu.ts'
import type { FeishuAlert } from './feishu-alert.ts'

const names = {
  environment: ['env', 'environment', '环境', '部署环境'],
  region: ['region', '地区', '地域', '区域'],
  service: ['service', '服务', '服务名'],
  dependency: ['dependency', 'upstream', '依赖', '上游服务'],
  model: ['model', '模型', '模型名'],
  provider: ['provider', '供应商', '提供商'],
  version: ['version', 'revision', '版本', '发布版本'],
}
type Dimension = keyof typeof names
const dimensions = Object.keys(names) as Dimension[]
const aliases = new Map(dimensions.flatMap(key => names[key].map(alias => [alias, key] as const)))
const objectField = new RegExp(String.raw`(?:^|[\s,，{])(${[...aliases.keys()].join('|')})(?:\s*[:：=]\s*|\s+)([^\s,，}（(]+)`, 'giu')
const scoped = ['environment', 'region'] as const
const entities = ['service', 'model', 'provider', 'dependency'] as const

/** Take identifiers only from dedicated lines or labelled object fields, never from a dashboard URL or the alarm prose. */
function attributes(trigger: Trigger, alert: FeishuAlert, rules: FeishuConfig['incidentRules']) {
  const labels: Partial<Record<Dimension, string>> = {}
  const ambiguous = new Set<Dimension>()
  function add(key: Dimension, raw: string) {
    const value = raw.trim()
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._/-]{0,95}$/u.test(value) || /^(?:all|null|none|unknown|全部|未知)$/i.test(value)
      || (labels[key] !== undefined && labels[key] !== value)) {
      ambiguous.add(key)
      delete labels[key]
    } else if (!ambiguous.has(key)) labels[key] = value
  }
  for (const line of trigger.text.split('\n')) {
    const field = /^\s*([^:：=]{1,24}?)\s*[:：=]\s*(.*)$/.exec(line)
    if (!field) continue
    const name = field[1]!.toLowerCase()
    const key = aliases.get(name)
    if (name === '项目|地域') add('region', field[2]!.split('|')[1] ?? '')
    if (key) {
      const raw = field[2]!
      add(key, key === 'region' ? /[（(]([a-z]{2}-[a-z0-9-]+)[）)]\s*$/.exec(raw)?.[1] ?? raw : raw)
    }
  }
  for (const field of alert.object.matchAll(objectField)) {
    const key = aliases.get(field[1]!.toLowerCase())
    if (key) add(key, field[2]!)
  }
  const binding = rules?.find(rule => rule.policy === alert.policy && rule.chatId === trigger.meta.chatId && rule.botId === trigger.actor.id)
  const configured: Dimension[] = []
  if (binding) {
    for (const key of ['environment', 'region', 'service', 'dependency'] as const) {
      const value = binding[key]
      if (!value) continue
      if (!labels[key]) configured.push(key)
      add(key, value)
    }
  }
  return { labels, configured, ambiguous: [...ambiguous], missingScope: scoped.filter(key => !labels[key]) }
}

export function alertEnvironment(trigger: Trigger, rules: FeishuConfig['incidentRules']) {
  const alert = trigger.meta.alert as FeishuAlert | undefined
  if (trigger.source !== 'feishu' || !alert) return
  const scope = attributes(trigger, { ...alert, object: typeof alert.object === 'string' ? alert.object : '' }, rules)
  return { environment: scope.labels.environment, ambiguous: scope.ambiguous.includes('environment') }
}

function notice(trigger: Trigger, rules: FeishuConfig['incidentRules']) {
  const alert = trigger.meta.alert as FeishuAlert | undefined
  if (trigger.source !== 'feishu' || trigger.human || !alert?.key || typeof alert.object !== 'string'
    || !trigger.meta.chatId || !trigger.actor.id || !['firing', 'recovered'].includes(alert.status)) return
  return { at: trigger.at, read: 'trigger/' + trigger.id, rule: alert.policy, kind: alert.kind, state: alert.ongoing ? 'ongoing' : alert.status,
    ...attributes(trigger, alert, rules), key: alert.key }
}
type Notice = NonNullable<ReturnType<typeof notice>>

function signals(anchor: Notice, item: Notice): string[] {
  const a = anchor.labels, b = item.labels
  if (anchor.ambiguous.length || item.ambiguous.length || scoped.some(key => a[key] !== b[key])) return []
  const shared: string[] = entities.filter(key => a[key] && a[key] === b[key])
  if (a.dependency && a.dependency === b.service) shared.push('upstream')
  if (a.service && a.service === b.dependency) shared.push('downstream')
  if (anchor.key === item.key) shared.push('same_alarm')
  // A generic release number is only informative in the context of the same service.
  if (a.service && a.service === b.service && a.version && b.version) shared.push(a.version === b.version ? 'same_version' : 'different_version')
  return shared
}

export const INCIDENT_LIMIT = 500
export const incidentStart = (trigger: Trigger) => new Date(Date.parse(trigger.at) - 6 * 3600_000).toISOString()

/** A chronological, direct comparison to the anchor. The store supplies newest-first rows visible at its arrival. */
export function incidentTimeline(anchor: Trigger, history: Trigger[], rules?: FeishuConfig['incidentRules']) {
  const current = notice(anchor, rules)
  if (!current) throw new Error('Expected a Feishu monitoring alert')
  const since = incidentStart(anchor)
  const events = history.slice(0, INCIDENT_LIMIT).flatMap(trigger => {
    if (trigger.id === anchor.id || trigger.meta.chatId !== anchor.meta.chatId || trigger.actor.id !== anchor.actor.id
      || trigger.at < since || trigger.at > anchor.at) return []
    const item = notice(trigger, rules)
    if (!item) return []
    const matched = signals(current, item)
    return matched.length ? [{ ...item, matched }] : []
  }).reverse()
  return { since, through: anchor.at, truncated: history.length > INCIDENT_LIMIT,
    caution: 'Shared labels are leads only. Missing scope is unverified. Check original alerts and evidence before linking tickets.',
    events: [...events, { ...current, matched: ['anchor'] }] }
}
