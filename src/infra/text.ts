/** Word counting and string formatting utilities for IM message limits and templates. */
const words = new Intl.Segmenter('zh', { granularity: 'word' })
export const IM_WORDS = 100
export const NOTE_WORDS = 30
/** Counts word-like segments across Chinese, English, and mixed text, ignoring punctuation. */
export function wordCount(text: string): number {
  let count = 0
  for (const segment of words.segment(text)) if (segment.isWordLike) count++
  return count
}
/** The start of `text` up to and including its `limit`-th word, with `…` when words were cut. */
export function wordPrefix(text: string, limit: number): string {
  let count = 0
  for (const segment of words.segment(text)) {
    if (segment.isWordLike && ++count > limit) return `${text.slice(0, segment.index).trimEnd()}…`
  }
  return text
}
/** Validates that an outgoing IM Markdown message does not exceed `IM_WORDS` (link labels and URLs both count toward the limit). */
export function checkedImText(text: string): string {
  const count = wordCount(text)
  if (count > IM_WORDS) throw new Error(`IM message has ${count} words; maximum is ${IM_WORDS}. Rewrite as a short high-level update. Do not split it into multiple messages.`)
  return text
}
export const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '')
/** Case-insensitive comparison for GitHub logins and repository names. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** High-signal credential patterns only. Keep these values out of agent handoffs even if a tool accidentally returned them. */
export function credentialText(text: string): boolean {
  return /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}|\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}/i.test(text)
    || /(?:api[_-]?key|password|access[_-]?token|secret[_-]?key)["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}/i.test(text)
    || /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/.test(text)
}
