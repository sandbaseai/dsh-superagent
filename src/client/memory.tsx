/** Memory: the notes agents and people keep across Sessions, grouped by scope, which a person can add, edit, pin and delete. */
import { useState, type FormEvent } from 'react'
import type { MemoryBody, MemoryView } from '../app/api.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Input, Switch } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { Field } from './settings-kit.tsx'
import { ConfirmButton, Hint, LabelValue, LoadState, StatusHead, When } from './widgets.tsx'

type Note = MemoryView['notes'][number]
type Draft = { scope: string; kind: MemoryBody['kind']; text: string; tickets: string; pinned: boolean }
const draftOf = (note: Note): Draft => ({ scope: note.scope, kind: note.kind, text: note.text, tickets: note.tickets.join(' '), pinned: !!note.pinned })
const bodyOf = (draft: Draft): MemoryBody => ({ scope: draft.scope, kind: draft.kind, text: draft.text,
  tickets: draft.tickets.split(/[\s,]+/).filter(Boolean), pinned: draft.pinned })

function NoteForm({ view, draft, onChange, onSubmit, onCancel, busy }: {
  view: MemoryView; draft: Draft; onChange: (draft: Draft) => void; onSubmit: () => void; onCancel: () => void; busy: boolean
}) {
  const { t } = usePanel()
  const scopes = ['global', ...view.domains.map(domain => `domain:${domain}`)]
  const submit = (event: FormEvent) => { event.preventDefault(); onSubmit() }
  return <form className="dt-form dt-memory-form" onSubmit={submit}>
    <div className="dt-grid3">
      <Field label={t('memoryScope')}><select className="dt-select" value={draft.scope} onChange={event => onChange({ ...draft, scope: event.target.value })}>
        {scopes.map(scope => <option key={scope} value={scope}>{scope}</option>)}</select></Field>
      <Field label={t('memoryKind')}><select className="dt-select" value={draft.kind}
        onChange={event => onChange({ ...draft, kind: event.target.value as Draft['kind'] })}>
        {view.kinds.map(kind => <option key={kind} value={kind}>{t(`memoryKind.${kind}`)}</option>)}</select></Field>
      <Field label={t('memoryTickets')} hint={t('memoryTicketsHint')}><Input className="dt-mono" value={draft.tickets} spellCheck={false}
        onChange={event => onChange({ ...draft, tickets: event.target.value })} /></Field>
    </div>
    <Field label={t('memoryText')}><textarea className="dt-textarea" rows={3} required maxLength={view.limits.text} value={draft.text}
      onChange={event => onChange({ ...draft, text: event.target.value })} /></Field>
    <div className="dt-actions">
      <Switch checked={draft.pinned} onChange={pinned => onChange({ ...draft, pinned })} label={t('memoryPin')} />
      <Button variant="ghost" size="sm" onClick={onCancel}>{t('cancel')}</Button>
      <Button variant="primary" size="sm" type="submit" disabled={busy}>{t('save')}</Button>
    </div>
  </form>
}

function NoteRow({ view, note, onSave, onDelete }: { view: MemoryView; note: Note; onSave: (body: MemoryBody) => Promise<boolean>
  onDelete: () => Promise<unknown> }) {
  const { t } = usePanel()
  const [draft, setDraft] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  if (draft) {
    return <li className="dt-row"><div className="dt-row-main"><NoteForm view={view} draft={draft} onChange={setDraft} busy={busy}
      onCancel={() => setDraft(undefined)}
      onSubmit={() => { setBusy(true); void onSave(bodyOf(draft)).then(saved => { setBusy(false); if (saved) setDraft(undefined) }) }} /></div></li>
  }
  return <li className="dt-row" data-inactive={note.active ? undefined : true}>
    <div className="dt-row-main">
      <div className="dt-row-title dt-memory-title"><span className="dt-tag" data-tone="neutral">{t(`memoryKind.${note.kind}`)}</span>
        <span className="dt-memory-text">{note.text}</span>
        {note.pinned && <span className="dt-status-text" data-state="done">{t('memoryPinned')}</span>}
        {!note.active && <span className="dt-status-text" data-state="idle">{t('memoryExpired')}</span>}</div>
      <div className="dt-row-meta">
        <span className="dt-mono">{note.id}</span>
        <span>{note.by === 'person' ? t('memoryByPerson') : t('memoryByAgent', { session: note.session ?? '' })}</span>
        <LabelValue label={t('memoryConfirmed')} value={<When at={note.confirmedAt} />} />
        {note.expiresAt && <LabelValue label={t(note.active ? 'memoryExpires' : 'memoryExpiredAt')} value={<When at={note.expiresAt} />} />}
        {note.tickets.length > 0 && <LabelValue label={t('memoryTickets')} value={<span className="dt-mono">{note.tickets.map(id => id.slice(0, 8)).join(' ')}</span>} />}
      </div>
    </div>
    <div className="dt-row-actions">
      <Button variant="ghost" size="sm" onClick={() => setDraft(draftOf(note))}>{t('memoryEdit')}</Button>
      <ConfirmButton icon="trash" label={t('remove')} title={t('remove')} message={t('memoryDeleteConfirm')} onConfirm={onDelete} />
    </div>
  </li>
}

export function MemoryStatus() {
  const { t, call, notify } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET memory'), [call])
  const [adding, setAdding] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const save = async (body: MemoryBody, id?: string): Promise<boolean> => {
    try {
      if (id) await call('PUT memory/:id', { id, body }); else await call('POST memory', { body })
      notify(t('memorySaved')); await reload(); return true
    } catch (failure) { notify(failure instanceof Error ? failure.message : String(failure)); return false }
  }
  const scopes = data ? ['global', ...data.domains.map(domain => `domain:${domain}`)] : []
  const extra = data ? [...new Set(data.notes.map(note => note.scope))].filter(scope => !scopes.includes(scope)) : []
  return <>
    <StatusHead hint={t('memoryIntro')} />
    <LoadState error={error} loading={!data} />
    {data && <>
      <div className="dt-actions">
        {!adding && <Button variant="outline" size="sm" icon={<Icon name="plus" />}
          onClick={() => setAdding({ scope: 'global', kind: 'fact', text: '', tickets: '', pinned: false })}>{t('memoryAdd')}</Button>}
      </div>
      {adding && <NoteForm view={data} draft={adding} onChange={setAdding} busy={busy} onCancel={() => setAdding(undefined)}
        onSubmit={() => { setBusy(true); void save(bodyOf(adding)).then(saved => { setBusy(false); if (saved) setAdding(undefined) }) }} />}
      {[...scopes, ...extra].map(scope => {
        const notes = data.notes.filter(note => note.scope === scope)
        const active = notes.filter(note => note.active)
        return <section key={scope} className="dt-section">
          <h3 className="dt-section-title"><span className="dt-mono">{scope}</span>
            <span className="dt-hint">{t('memoryUsage', { notes: String(active.length), max: String(data.limits.scopeNotes),
              chars: String(active.reduce((sum, note) => sum + note.text.length, 0)), maxChars: String(data.limits.scopeChars) })}</span></h3>
          {notes.length ? <ul className="dt-list">{notes.map(note => <NoteRow key={note.id} view={data} note={note}
            onSave={body => save(body, note.id)}
            onDelete={async () => { await call('DELETE memory/:id', { id: note.id }); await reload() }} />)}</ul>
            : <Hint>{t('memoryEmpty')}</Hint>}
        </section>
      })}
    </>}
  </>
}
