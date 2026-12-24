'use client';

// ============================================================
// The staff assistant: a person asks about a customer, a case or their
// tasks, and it answers from the CRM records they can open themselves
// (POST /api/assist/staff). It cannot send, change or export anything.
// The one thing it can prepare is a note on a customer, shown as a card
// under its answer and saved only when the person presses Save on it.
//
// The conversation holds customer details, so it lives in this
// component's memory only: never localStorage or any other storage.
// "New chat" or a reload clears it.
//
// The assistant has its own switch, off by default (GET/PUT
// /api/assist/staff/settings), handled as the inbox Assistant panel
// handles its own: read when the panel opens; a person who can toggle
// it sees the switch; one who cannot is told who can switch it on.
// ============================================================

import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  AlertTriangle,
  Loader2,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { StaffNoteCard } from '@/components/assist/staff-note-card';
import { CONTACT_NOTE_ADDED_EVENT } from '@/lib/contacts/note-events';
import {
  askStaffAssistant,
  cleanQuestion,
  dropNote,
  failureMessageKey,
  loadStaffAssistSettings,
  MESSAGE_MAX_CHARS,
  saveNote,
  saveStaffAssistEnabled,
  staffAssistGate,
  toolLabelKey,
  type LookedAt,
  type PreparedNote,
  type StaffAssistFailure,
  type StaffAssistSettingsState,
} from '@/lib/staff-assist/client';

interface Exchange {
  id: number;
  question: string;
  answer?: string;
  looked?: LookedAt[];
  limited?: boolean;
  notes?: PreparedNote[];
  failure?: StaffAssistFailure;
}

/** Failures worth asking again without changing anything. */
const RETRYABLE: ReadonlySet<StaffAssistFailure> = new Set([
  'generic',
  'ai_failed',
  'rate_limited',
]);

const EXAMPLES = ['example1', 'example2', 'example3', 'example4'] as const;

const viaFetch = (url: string, init?: RequestInit) => fetch(url, init);

/** Give up the notes nobody will save, so none stays open for them. */
function dropOpenNotes(notes: readonly PreparedNote[] = []) {
  for (const n of notes)
    if (n.state === 'open') void dropNote(viaFetch, n.card);
}

export function StaffAssistantPanel({
  open,
  onOpenChange,
  initialQuestion,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Put in the box (not sent) each time the panel opens. */
  initialQuestion?: string;
}) {
  const t = useTranslations('StaffAssistant');
  const inputId = useId();
  const switchId = useId();
  const [settings, setSettings] = useState<StaffAssistSettingsState>('loading');
  const [toggling, setToggling] = useState(false);
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  // Bumped by "New chat": an answer to a cleared chat is dropped.
  const chatGen = useRef(0);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // On each opening: re-read the switch, and take the question handed in.
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setSettings('loading');
      if (initialQuestion) setDraft(initialQuestion);
    }
  }

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void loadStaffAssistSettings(viaFetch).then((s) => {
      if (!cancelled) setSettings(s ?? 'failed');
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
    // Not on every change to a prepared note: Save on an older card would
    // jump to the end.
  }, [exchanges.length, busy]);

  const gate = staffAssistGate(settings);

  // The box only exists once the switch is read: move focus into it then,
  // not leave a keyboard user on the close button.
  useEffect(() => {
    if (open && gate === 'ready') inputRef.current?.focus();
  }, [open, gate]);

  async function toggle(enabled: boolean) {
    if (toggling) return;
    setToggling(true);
    const stored = await saveStaffAssistEnabled(viaFetch, enabled);
    setToggling(false);
    if (stored === null) {
      toast.error(t('toggleFailed'));
      return;
    }
    setSettings((s) => (typeof s === 'object' ? { ...s, enabled: stored } : s));
  }

  /**
   * The pressed button goes away: the question box takes the focus at
   * once. Not when an answer arrives: by then the person may be typing in
   * another note. Not on a touch screen, where it opens the keyboard.
   */
  function toBox() {
    if (window.matchMedia('(pointer: coarse)').matches) return;
    inputRef.current?.focus();
  }

  async function send(raw: string, base: Exchange[]) {
    const q = cleanQuestion(raw);
    if (!q || busy) return;
    toBox();
    const id = ++seq.current;
    const gen = chatGen.current;
    setExchanges([...base, { id, question: q }]);
    setDraft('');
    setBusy(true);
    const r = await askStaffAssistant(viaFetch, q, base);
    const notes = r.ok
      ? r.cards.map((card): PreparedNote => ({ card, state: 'open' }))
      : [];
    // "New chat" meanwhile: it already reset busy, and may be busy again.
    if (gen !== chatGen.current) return dropOpenNotes(notes);
    setBusy(false);
    setExchanges((list) =>
      list.map((e) =>
        e.id !== id
          ? e
          : r.ok
            ? {
                ...e,
                answer: r.answer,
                looked: r.looked,
                limited: r.limited,
                notes,
              }
            : { ...e, failure: r.failure }
      )
    );
  }

  function retry(e: Exchange) {
    void send(
      e.question,
      exchanges.filter((x) => x.id !== e.id)
    );
  }

  function setNote(id: number, index: number, next: PreparedNote) {
    setExchanges((list) =>
      list.map((e) =>
        e.id !== id
          ? e
          : { ...e, notes: e.notes?.map((n, i) => (i === index ? next : n)) }
      )
    );
  }

  async function save(id: number, index: number, note: PreparedNote) {
    const { card, state, draft: changed } = note;
    if (state !== 'open') return;
    setNote(id, index, { card, state: 'saving', draft: changed });
    toBox();
    const r = await saveNote(viaFetch, card, changed ?? card.note);
    if (!r.ok) {
      const again = r.error === 'again';
      setNote(id, index, {
        card: r.card,
        state: again ? 'open' : 'lost',
        error: r.error,
        draft: changed,
      });
      return;
    }
    setNote(id, index, { card: r.card, state: 'saved' });
    // The customer may be open under this panel.
    window.dispatchEvent(
      new CustomEvent(CONTACT_NOTE_ADDED_EVENT, { detail: card.contactId })
    );
  }

  function drop(id: number, index: number, { card, state }: PreparedNote) {
    if (state !== 'open') return;
    setNote(id, index, { card, state: 'dropped' });
    void dropNote(viaFetch, card);
    toBox();
  }

  function newChat() {
    chatGen.current += 1;
    for (const e of exchanges) dropOpenNotes(e.notes);
    setExchanges([]);
    setDraft('');
    setBusy(false);
    toBox();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send(draft, exchanges);
    }
  }

  const last = exchanges.at(-1);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col gap-3 sm:max-w-xl">
        <div className="flex items-start justify-between gap-3 pe-8">
          <div className="min-w-0">
            <DialogTitle className="flex items-center gap-2">
              <Sparkles className="size-4 shrink-0" aria-hidden="true" />
              {t('title')}
            </DialogTitle>
            <DialogDescription className="mt-1 flex items-center gap-1.5 text-xs">
              <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
              {t('canDo')}
            </DialogDescription>
          </div>
          {gate === 'ready' && exchanges.length > 0 && (
            <Button type="button" variant="outline" size="sm" onClick={newChat}>
              {t('newChat')}
            </Button>
          )}
        </div>

        {typeof settings === 'object' && settings.canToggle && (
          // Not a <label>: a label forwards its click to the switch, so one
          // click on the switch toggled it twice (the inbox panel's fix).
          <div className="bg-card-2 flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm">
            <span>
              <span id={`${switchId}-label`} className="font-medium">
                {t('switch.label')}
              </span>
              <span
                id={`${switchId}-hint`}
                className="text-muted-foreground block text-xs"
              >
                {t('switch.hint')}
              </span>
            </span>
            <Switch
              aria-labelledby={`${switchId}-label`}
              aria-describedby={`${switchId}-hint`}
              checked={settings.enabled}
              disabled={toggling}
              onCheckedChange={(v) => void toggle(v)}
            />
          </div>
        )}

        {gate === 'loading' && (
          <p
            role="status"
            className="text-muted-foreground flex items-center gap-2 text-sm"
          >
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            {t('loading')}
          </p>
        )}
        {gate === 'failed' && (
          <p className="text-muted-foreground text-sm">{t('loadFailed')}</p>
        )}
        {gate === 'off_toggle' && (
          <p className="text-muted-foreground text-sm">{t('offToggle')}</p>
        )}
        {gate === 'off' && (
          <p className="text-muted-foreground text-sm">{t('offNotice')}</p>
        )}
        {gate === 'not_for_role' && (
          <p className="text-muted-foreground text-sm">{t('notForRole')}</p>
        )}

        {gate === 'ready' && (
          <>
            <div
              role="log"
              aria-live="polite"
              aria-label={t('conversation')}
              className="border-border bg-card-2 min-h-40 flex-1 space-y-3 overflow-y-auto rounded-lg border p-3"
            >
              {exchanges.length === 0 && (
                <div className="text-muted-foreground space-y-2 text-sm">
                  <p>{t('empty')}</p>
                  <ul className="list-disc space-y-1 ps-5">
                    {EXAMPLES.map((k) => (
                      <li key={k}>
                        <button
                          type="button"
                          className="text-foreground text-start underline-offset-2 hover:underline"
                          onClick={() => {
                            setDraft(t(k));
                            toBox();
                          }}
                        >
                          {t(k)}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {exchanges.map((e) => (
                <div key={e.id} className="space-y-2">
                  <div className="flex justify-end">
                    <p
                      dir="auto"
                      className="bg-primary text-primary-foreground max-w-[85%] rounded-xl px-3 py-2 text-sm whitespace-pre-wrap"
                    >
                      <span className="sr-only">{t('you')}: </span>
                      {e.question}
                    </p>
                  </div>
                  {e.failure && (
                    <div className="flex flex-col items-end gap-2">
                      <p className="bg-destructive-soft text-destructive flex max-w-[85%] items-start gap-1.5 rounded-md px-2 py-1.5 text-xs">
                        <AlertTriangle
                          className="mt-0.5 size-4 shrink-0"
                          aria-hidden="true"
                        />
                        {t(failureMessageKey(e.failure))}
                      </p>
                      {e === last && RETRYABLE.has(e.failure) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => retry(e)}
                        >
                          <RotateCcw className="size-4" aria-hidden="true" />
                          {t('retry')}
                        </Button>
                      )}
                    </div>
                  )}
                  {e.answer !== undefined && (
                    <div className="flex justify-start">
                      <div className="bg-card border-border max-w-[90%] rounded-xl border px-3 py-2 text-sm">
                        <span className="sr-only">{t('assistant')}: </span>
                        <p dir="auto" className="whitespace-pre-wrap">
                          {e.answer}
                        </p>
                        {e.looked && e.looked.length > 0 && (
                          <LookedAtRow looked={e.looked} />
                        )}
                        {e.limited && (
                          <p className="bg-warning-soft text-warning mt-2 flex items-start gap-1.5 rounded-md px-2 py-1 text-xs">
                            <AlertTriangle
                              className="mt-0.5 size-4 shrink-0"
                              aria-hidden="true"
                            />
                            {t('limited')}
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                  {e.notes?.map((n, i) => (
                    <StaffNoteCard
                      key={i}
                      note={n}
                      onSave={() => void save(e.id, i, n)}
                      onDraft={(text) => {
                        setNote(e.id, i, { ...n, draft: text });
                        if (text === undefined) toBox();
                      }}
                      onDrop={() => drop(e.id, i, n)}
                      onOpenCustomer={() => onOpenChange(false)}
                    />
                  ))}
                </div>
              ))}
              {busy && (
                <p className="text-muted-foreground flex items-center gap-2 text-sm">
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  {t('thinking')}
                </p>
              )}
              <div ref={endRef} />
            </div>

            <div className="flex items-end gap-2">
              <label htmlFor={inputId} className="sr-only">
                {t('inputLabel')}
              </label>
              <Textarea
                ref={inputRef}
                id={inputId}
                rows={2}
                dir="auto"
                maxLength={MESSAGE_MAX_CHARS}
                value={draft}
                placeholder={t('placeholder')}
                onChange={(ev) => setDraft(ev.target.value)}
                onKeyDown={onKeyDown}
                className="max-h-32 min-h-12 flex-1"
              />
              <Button
                type="button"
                disabled={busy || !cleanQuestion(draft)}
                onClick={() => void send(draft, exchanges)}
              >
                <Send className="size-4 rtl:rotate-180" aria-hidden="true" />
                {t('send')}
              </Button>
            </div>
            <p className="text-muted-foreground text-xs">{t('privacy')}</p>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** "Looked at:" chips: known tools only; one that did not work is muted. */
function LookedAtRow({ looked }: { looked: LookedAt[] }) {
  const t = useTranslations('StaffAssistant');
  const shown = looked.flatMap((l) => {
    const key = toolLabelKey(l.tool);
    return key ? [{ ...l, key }] : [];
  });
  if (shown.length === 0) return null;
  return (
    <p className="text-muted-foreground mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <Search className="size-4 shrink-0" aria-hidden="true" />
      <span>{t('lookedAt')}</span>
      {shown.map((l) => (
        <span
          key={l.tool}
          className={
            l.ok
              ? 'border-border text-foreground rounded-full border px-2 py-0.5'
              : 'border-border text-muted-foreground rounded-full border border-dashed px-2 py-0.5'
          }
        >
          {t(l.key)}
          {!l.ok && <span className="sr-only"> ({t('toolNotRead')})</span>}
        </span>
      ))}
    </p>
  );
}
