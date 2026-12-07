'use client';

/**
 * The second brain's Search page (package 022e). Search is read-only;
 * a hit shows its redacted snippet, its source kind, an AI-generated
 * chip and a link to its case, never its score. "Remember this" writes,
 * and the page is agent and up (its layout), so every reader is staff.
 * A current hit can be marked outdated or replaced by a new note (in the
 * old hit's case, never another); a staff mark the reader may undo shows
 * Undo. The server decides every one of these again.
 * Only `@/lib/brain/ui` may be imported from here: the rest of lib/brain
 * is server code.
 */

import Link from 'next/link';
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Search } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { BrainSettingsLink } from '@/components/brain/brain-settings-link';
import { Textarea } from '@/components/ui/textarea';
import { useAuth } from '@/hooks/use-auth';
import { parseCaseSwitches } from '@/lib/cases/settings-ui';
import {
  BRAIN_QUERY_MAX,
  BRAIN_REMEMBER_MAX,
  type BrainReplaceProblem,
  type BrainUiHit,
  canMarkOutdated,
  hitHref,
  isBrainDisabled,
  parseRememberAnswer,
  parseReplaceAnswer,
  parseSearchHits,
  queryProblem,
  rememberCaseOptions,
  replaceCaseFor,
  replaceErrorKey,
  replaceProblem,
} from '@/lib/brain/ui';

async function post(
  url: string,
  body: unknown
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** "12 Nov 2026" in the active locale; '' for a time that does not parse. */
function formatDay(iso: string | null, locale: string): string {
  if (iso === null) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(d);
}

/** One hit's badges, case link, snippet and buttons (a current hit or an older version). */
function HitBody({ hit, actions }: { hit: BrainUiHit; actions?: ReactNode }) {
  const t = useTranslations('Brain');
  const locale = useLocale();
  const href = hitHref(hit);
  const day = formatDay(hit.replacedAt, locale);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{t(`kind.${hit.sourceKind}`)}</Badge>
          {hit.aiGenerated ? <Badge variant="outline">{t('ai')}</Badge> : null}
          {hit.status === 'replaced' ? (
            <Badge className="bg-warning-soft text-warning">
              {day === '' ? t('replaced') : t('replacedOn', { date: day })}
            </Badge>
          ) : null}
        </span>
        {href !== null ? (
          <Link href={href} className="text-primary underline">
            {t('openCase')}
          </Link>
        ) : (
          <span className="text-muted-foreground">{t('noCase')}</span>
        )}
      </div>
      <p className="text-sm break-words whitespace-pre-wrap">{hit.snippet}</p>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </>
  );
}

type Saved =
  | 'saved'
  | 'skipped'
  | 'refused'
  | 'replaced'
  | 'replacePartial'
  | BrainReplaceProblem;

/** The status line above the results after a mark or an undo. */
type ActionDone = 'marked' | 'alreadyMarked' | 'undone' | 'alreadyUndone';
type ActionStatus = ActionDone | BrainReplaceProblem;

const ACTION_DONE: readonly ActionStatus[] = [
  'marked',
  'alreadyMarked',
  'undone',
  'alreadyUndone',
];

export function BrainSearch({ caseId }: { caseId: string | null }) {
  const t = useTranslations('Brain');
  const { isAdmin } = useAuth();
  const [query, setQuery] = useState('');
  const [touched, setTouched] = useState(false);
  const [hits, setHits] = useState<BrainUiHit[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [disabled, setDisabled] = useState(false);
  const [text, setText] = useState('');
  const [remCase, setRemCase] = useState(caseId ?? '');
  const [saved, setSaved] = useState<Saved | null>(null);
  /** Why a replacement note couldn't mark the old item ('replacePartial'). */
  const [partialReason, setPartialReason] =
    useState<BrainReplaceProblem | null>(null);
  const [busy, setBusy] = useState(false);
  /** The hit being replaced: the remember card is in replace mode. */
  const [replacing, setReplacing] = useState<BrainUiHit | null>(null);
  const [replaceText, setReplaceText] = useState('');
  /** The item a mark or undo is in flight for. */
  const [acting, setActing] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<ActionStatus | null>(null);
  const replaceBox = useRef<HTMLTextAreaElement>(null);
  /** The query of the last search, re-run after a change. */
  const lastQuery = useRef<string | null>(null);

  // Show the "off" notice on arrival, not only after the first refused
  // search: read the workspace switch once. Any error leaves the form up
  // (the routes still refuse with brain_disabled).
  useEffect(() => {
    let cancelled = false;
    fetch('/api/cases/config/settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (!cancelled && parseCaseSwitches(json)?.brainEnabled === false)
          setDisabled(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const req = useRef(0);
  const problem = queryProblem(query);

  // Entering replace mode (or switching its target) puts the cursor in
  // the new note's box, which also scrolls the card into view.
  useEffect(() => {
    if (replacing !== null) replaceBox.current?.focus();
  }, [replacing]);

  function search() {
    setTouched(true);
    if (problem !== null) return;
    setActionStatus(null);
    void runSearch(query.trim());
  }

  /** Re-runs the last search so a change shows; nothing before the first. */
  function refresh() {
    if (lastQuery.current !== null) void runSearch(lastQuery.current);
  }

  async function runSearch(q: string) {
    lastQuery.current = q;
    const id = ++req.current;
    setLoading(true);
    setFailed(false);
    try {
      const answer = await post('/api/brain/search', {
        query: q,
        ...(caseId ? { caseId } : {}),
      });
      if (id !== req.current) return;
      if (isBrainDisabled(answer.status, answer.body)) {
        setDisabled(true);
        return;
      }
      const parsed =
        answer.status === 200 ? parseSearchHits(answer.body) : null;
      if (parsed === null) setFailed(true);
      else setHits(parsed);
    } catch {
      if (id === req.current) setFailed(true);
    } finally {
      if (id === req.current) setLoading(false);
    }
  }

  async function remember() {
    const old = replacing;
    const body = (old === null ? text : replaceText).trim();
    if (body === '' || busy || acting !== null) return;
    // A replacement lives in the old item's case; no select is shown.
    const noteCase = old === null ? remCase || null : replaceCaseFor(old);
    setBusy(true);
    setSaved(null);
    setPartialReason(null);
    try {
      const answer = await post('/api/brain/remember', {
        text: body,
        ...(noteCase ? { caseId: noteCase } : {}),
        ...(old !== null ? { replacesItemId: old.itemId } : {}),
      });
      if (isBrainDisabled(answer.status, answer.body)) {
        setDisabled(true);
        return;
      }
      if (answer.status === 201) {
        const parsed = parseRememberAnswer(answer.body);
        if (old === null) {
          const duplicate = parsed?.duplicate === true;
          setSaved(duplicate ? 'skipped' : 'saved');
          if (!duplicate) setText('');
          return;
        }
        // Nothing was stored (forgotten before, or the contact is marked):
        // no "Saved, but…"; the form stays open to change the text.
        if (parsed !== null && parsed.itemIds.length === 0) {
          setSaved('skipped');
          return;
        }
        // The text is an earlier note of this person's (notes de-duplicate
        // across cases), so nothing new was saved and nothing was marked:
        // no "Saved, but…"; the form keeps the text so it can be changed.
        if (parsed?.replaceError === 'DUPLICATE_NOTE') {
          setSaved('duplicateNote');
          return;
        }
        // The note is stored either way; only the mark may have failed.
        setReplacing(null);
        setReplaceText('');
        if (parsed?.replaced === false) {
          setSaved('replacePartial');
          setPartialReason(replaceErrorKey(parsed.replaceError));
        } else {
          setSaved('replaced');
        }
        refresh();
      } else if (answer.status === 422) {
        setSaved('refused');
      } else {
        setSaved(replaceProblem(answer.status, answer.body));
      }
    } catch {
      setSaved('failed');
    } finally {
      setBusy(false);
    }
  }

  /** Mark outdated (`/api/brain/replaced`) or undo a mark (`.../undo`). */
  async function changeMark(hit: BrainUiHit, undo: boolean) {
    if (acting !== null || busy) return;
    setActing(hit.itemId);
    setActionStatus(null);
    try {
      const answer = await post(
        undo ? '/api/brain/replaced/undo' : '/api/brain/replaced',
        { itemId: hit.itemId }
      );
      if (isBrainDisabled(answer.status, answer.body)) {
        setDisabled(true);
        return;
      }
      const parsed =
        answer.status === 200 ? parseReplaceAnswer(answer.body) : null;
      if (parsed === null) {
        setActionStatus(
          answer.status === 200
            ? 'failed'
            : replaceProblem(answer.status, answer.body)
        );
      } else if (undo) {
        setActionStatus(parsed.changed ? 'undone' : 'alreadyUndone');
      } else {
        setActionStatus(parsed.changed ? 'marked' : 'alreadyMarked');
      }
      // Any 200 may have changed something: show the server's view.
      if (answer.status === 200) refresh();
    } catch {
      setActionStatus('failed');
    } finally {
      setActing(null);
    }
  }

  function startReplace(hit: BrainUiHit) {
    setReplacing(hit);
    setSaved(null);
    setPartialReason(null);
  }

  function cancelReplace() {
    setReplacing(null);
    setReplaceText('');
    setSaved(null);
    setPartialReason(null);
  }

  const pending = acting !== null || busy;

  /** A refusal's message; an unknown one is the existing generic failure. */
  function problemMessage(p: BrainReplaceProblem): string {
    return p === 'failed' ? t('remember.failed') : t(`replaceErrors.${p}`);
  }

  function savedMessage(value: Saved): string {
    switch (value) {
      case 'saved':
      case 'skipped':
      case 'refused':
        return t(`remember.${value}`);
      case 'replaced':
        return t('replace.saved');
      case 'replacePartial':
        return partialReason === null || partialReason === 'failed'
          ? t('replace.partial')
          : `${t('replace.partial')} ${problemMessage(partialReason)}`;
      default:
        return problemMessage(value);
    }
  }

  /** Mark outdated / Replace... on a current top-level hit; else Undo if allowed. */
  function hitActions(hit: BrainUiHit) {
    if (!canMarkOutdated(hit)) return undoAction(hit);
    return (
      <>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => void changeMark(hit, false)}
        >
          {t('actions.markOutdated')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          aria-pressed={replacing?.itemId === hit.itemId}
          onClick={() => startReplace(hit)}
        >
          {t('actions.replace')}
        </Button>
      </>
    );
  }

  /** Undo on a replaced hit (top level or older version) the reader may undo. */
  function undoAction(hit: BrainUiHit) {
    if (!hit.undoable) return null;
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() => void changeMark(hit, true)}
      >
        {t('actions.undo')}
      </Button>
    );
  }

  const header = (
    <div className="space-y-1">
      <p className="text-muted-foreground text-sm">{t('notice')}</p>
    </div>
  );

  if (disabled) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-4 p-4 md:p-6">
        {header}
        <Card>
          <CardContent>
            <p className="text-muted-foreground text-sm" role="status">
              {t('disabled')}
            </p>
            {isAdmin ? <BrainSettingsLink label={t('openSettings')} /> : null}
          </CardContent>
        </Card>
      </div>
    );
  }

  const options = rememberCaseOptions(hits ?? [], caseId);
  const optionLabel = (id: string) => {
    if (id === caseId) return t('remember.scopedCase');
    const n = (hits ?? []).findIndex((h) => h.caseId === id) + 1;
    return t('remember.hitCase', { n });
  };

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 p-4 md:p-6">
      {header}
      {caseId ? (
        <p className="text-sm">
          {t('scope')}{' '}
          <Link href="/brain" className="text-primary underline">
            {t('scopeClear')}
          </Link>
        </p>
      ) : null}

      <form
        role="search"
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          search();
        }}
      >
        <Input
          type="search"
          aria-label={t('query')}
          placeholder={t('placeholder')}
          value={query}
          maxLength={BRAIN_QUERY_MAX + 100}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Button type="submit" disabled={loading}>
          <Search className="size-4" aria-hidden />
          {t('search')}
        </Button>
      </form>
      {touched && problem !== null ? (
        <p className="text-destructive text-sm" role="alert">
          {problem === 'short' ? t('tooShort') : t('tooLong')}
        </p>
      ) : null}
      {loading ? (
        <p className="text-muted-foreground text-sm" role="status">
          {t('loading')}
        </p>
      ) : null}
      {!loading && failed ? (
        <p className="text-destructive text-sm" role="alert">
          {t('failed')}
        </p>
      ) : null}
      {!loading && !failed && hits !== null && hits.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('empty')}</p>
      ) : null}
      {acting !== null ? (
        <p className="text-muted-foreground text-sm" role="status">
          {t('actions.working')}
        </p>
      ) : actionStatus !== null ? (
        <p
          role="status"
          className={
            ACTION_DONE.includes(actionStatus)
              ? 'text-muted-foreground text-sm'
              : 'text-destructive text-sm'
          }
        >
          {ACTION_DONE.includes(actionStatus)
            ? t(`actions.${actionStatus}`)
            : problemMessage(actionStatus as BrainReplaceProblem)}
        </p>
      ) : null}
      {!loading && !failed && hits !== null && hits.length > 0 ? (
        <ul className="space-y-2" aria-label={t('results')}>
          {hits.map((h) => (
            <li key={h.itemId}>
              <Card size="sm">
                <CardContent className="space-y-2">
                  <HitBody hit={h} actions={hitActions(h)} />
                  {h.olderVersions.length > 0 ? (
                    <details className="text-sm">
                      <summary className="text-primary cursor-pointer">
                        {t('olderVersions', { count: h.olderVersions.length })}
                      </summary>
                      <ul className="mt-2 space-y-2">
                        {h.olderVersions.map((o) => (
                          <li
                            key={o.itemId}
                            className="bg-card-2 space-y-2 rounded-md p-2"
                          >
                            <HitBody hit={o} actions={undoAction(o)} />
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>
            {replacing !== null ? t('replace.title') : t('remember.title')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void remember();
            }}
          >
            {replacing !== null ? (
              <ReplaceFields
                hit={replacing}
                text={replaceText}
                onText={setReplaceText}
                box={replaceBox}
                busy={busy}
                locked={pending}
                onCancel={cancelReplace}
              />
            ) : (
              <>
                <label className="block space-y-1 text-sm">
                  <span>{t('remember.text')}</span>
                  <Textarea
                    rows={3}
                    maxLength={BRAIN_REMEMBER_MAX}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                  />
                </label>
                <label className="block space-y-1 text-sm">
                  <span>{t('remember.case')}</span>
                  <select
                    className="border-input bg-card dark:bg-input/30 block h-9 w-full rounded-md border px-2 text-sm"
                    value={remCase}
                    onChange={(e) => setRemCase(e.target.value)}
                  >
                    <option value="">{t('remember.noCase')}</option>
                    {options.map((id) => (
                      <option key={id} value={id}>
                        {optionLabel(id)}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="text-muted-foreground text-xs">
                  {t('remember.hint')}
                </p>
                <Button type="submit" disabled={pending || text.trim() === ''}>
                  {busy ? t('remember.saving') : t('remember.save')}
                </Button>
              </>
            )}
            {saved !== null ? (
              <p
                role="status"
                className={
                  saved === 'saved' || saved === 'replaced'
                    ? 'text-success text-sm'
                    : saved === 'skipped'
                      ? 'text-muted-foreground text-sm'
                      : saved === 'replacePartial'
                        ? 'text-warning text-sm'
                        : 'text-destructive text-sm'
                }
              >
                {savedMessage(saved)}
              </p>
            ) : null}
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

/** The remember card's body in replace mode: old snippet, new text, the fixed case. */
function ReplaceFields({
  hit,
  text,
  onText,
  box,
  busy,
  locked,
  onCancel,
}: {
  hit: BrainUiHit;
  text: string;
  onText: (value: string) => void;
  box: RefObject<HTMLTextAreaElement | null>;
  busy: boolean;
  /** Any request in flight (a mark or undo too). */
  locked: boolean;
  onCancel: () => void;
}) {
  const t = useTranslations('Brain');
  const noteCase = replaceCaseFor(hit);
  const href = noteCase === null ? null : hitHref({ caseId: noteCase });
  return (
    <>
      <div className="space-y-1 text-sm">
        <span>{t('replace.old')}</span>
        <p className="bg-card-2 text-muted-foreground rounded-md p-2 break-words whitespace-pre-wrap line-through">
          {hit.snippet}
        </p>
      </div>
      <label className="block space-y-1 text-sm">
        <span>{t('replace.text')}</span>
        <Textarea
          ref={box}
          rows={3}
          maxLength={BRAIN_REMEMBER_MAX}
          value={text}
          onChange={(e) => onText(e.target.value)}
        />
      </label>
      <div className="space-y-1 text-sm">
        <span>{t('replace.case')}</span>
        <p className="text-muted-foreground">
          {href === null ? (
            t('remember.noCase')
          ) : (
            <>
              {t('replace.sameCase')}{' '}
              <Link href={href} className="text-primary underline">
                {t('openCase')}
              </Link>
            </>
          )}
        </p>
      </div>
      <p className="text-muted-foreground text-xs">{t('remember.hint')}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={locked || text.trim() === ''}>
          {busy ? t('remember.saving') : t('replace.save')}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
        >
          {t('replace.cancel')}
        </Button>
      </div>
    </>
  );
}
