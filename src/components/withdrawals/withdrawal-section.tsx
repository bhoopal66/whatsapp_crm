'use client';

/**
 * Customer withdrawal on the case page (migration 429). The coordinator
 * asks with a reason; the agents put questions to the coordinator, the RO
 * and the team leader (answered on /withdrawals); the team leader decides;
 * the coordinator submits and Compass records Customer Withdrawn. The
 * server decides who may do what: the buttons only follow the role.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { asObj, useCaseResource } from '@/components/cases/case-page/tab-kit';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

interface Question {
  id: string;
  asked_role: 'coordinator' | 'agent' | 'team_lead';
  asked_name: string | null;
  question: string;
  answer: string | null;
  /** Set when the person asked was moved off the case or left: the same
   *  question was put to the person handling it now (429). */
  superseded_at?: string | null;
}
interface RequestRow {
  id: string;
  state: string;
  reason: string;
  decision_note: string | null;
  sync_error: string | null;
}
interface State {
  role: string | null;
  request: RequestRow | null;
  questions: Question[];
}

const LIVE = [
  'interview',
  'feedback',
  'awaiting_leader',
  'approved',
  'submitted',
];

function parse(json: unknown): State {
  const d = asObj(json);
  if (!d || !Array.isArray(d.questions)) throw new Error('withdrawal');
  return {
    role: typeof d.role === 'string' ? d.role : null,
    request: (d.request as RequestRow | null) ?? null,
    questions: d.questions as Question[],
  };
}

async function post(url: string, body: unknown): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    const b = (await res.json().catch(() => ({}))) as { error?: string };
    return b.error ?? 'error';
  } catch {
    return 'error';
  }
}

export function WithdrawalSection({ caseId }: { caseId: string }) {
  const t = useTranslations('Withdrawals');
  const tc = useTranslations('Cases');
  const { data, reload } = useCaseResource(
    `/api/cases/${encodeURIComponent(caseId)}/withdrawal`,
    parse
  );
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  if (!data) return null;
  const { role, request, questions } = data;
  const isCoord =
    role === 'coordinator' || role === 'admin' || role === 'super_admin';
  const isLeader =
    role === 'team_lead' || role === 'admin' || role === 'super_admin';
  const live = request && LIVE.includes(request.state);

  const act = async (url: string, body: unknown) => {
    setBusy(true);
    const err = await post(url, body);
    setBusy(false);
    if (err) toast.error(err === 'error' ? t('failed') : err);
    else {
      setReason('');
      setNote('');
    }
    await reload();
  };

  return (
    <section className="bg-card space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-foreground text-sm font-semibold">
          {t('caseTitle')}
        </h3>
        {request && (
          <Badge variant="outline">{t(`state.${request.state}`)}</Badge>
        )}
      </div>
      {request && (
        <p className="text-muted-foreground text-sm">
          {t('reasonLine', { reason: request.reason })}
        </p>
      )}
      {request?.decision_note && (
        <p className="text-sm">
          {t('decisionLine', { note: request.decision_note })}
        </p>
      )}
      {request?.sync_error && request.state === 'submitted' && (
        <p className="text-destructive text-sm">
          {t('syncError', { error: request.sync_error })}
        </p>
      )}
      {live && questions.length > 0 && (
        <ul className="space-y-2">
          {questions.map((q) => (
            <li key={q.id} className="bg-card-2 rounded-md p-2 text-sm">
              <p className="text-muted-foreground text-xs">
                {t(`askedRole.${q.asked_role}`)} ·{' '}
                {q.asked_name || tc('unknownPerson')}
              </p>
              <p>{q.question}</p>
              <p
                className={
                  q.answer
                    ? 'mt-1 whitespace-pre-wrap'
                    : 'text-muted-foreground mt-1 italic'
                }
              >
                {q.answer ??
                  (q.superseded_at ? t('askedAgain') : t('notAnswered'))}
              </p>
            </li>
          ))}
        </ul>
      )}
      {!live && isCoord && (
        <div className="space-y-2">
          <Textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('reasonPlaceholder')}
            maxLength={1000}
          />
          <Button
            size="sm"
            disabled={busy || reason.trim().length < 10}
            onClick={() =>
              act(`/api/cases/${encodeURIComponent(caseId)}/withdrawal`, {
                reason,
              })
            }
          >
            {t('ask')}
          </Button>
          <p className="text-muted-foreground text-xs">{t('askHelp')}</p>
        </div>
      )}
      {request?.state === 'awaiting_leader' && isLeader && (
        <div className="space-y-2">
          <Textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('notePlaceholder')}
            maxLength={1000}
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                act(`/api/withdrawals/${encodeURIComponent(request.id)}`, {
                  action: 'decide',
                  approve: true,
                  note,
                })
              }
            >
              {t('approve')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || note.trim().length < 10}
              onClick={() =>
                act(`/api/withdrawals/${encodeURIComponent(request.id)}`, {
                  action: 'decide',
                  approve: false,
                  note,
                })
              }
            >
              {t('reject')}
            </Button>
          </div>
        </div>
      )}
      {request?.state === 'approved' && isCoord && (
        <div className="space-y-1">
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              act(`/api/withdrawals/${encodeURIComponent(request.id)}`, {
                action: 'submit',
              })
            }
          >
            {t('submit')}
          </Button>
          <p className="text-muted-foreground text-xs">{t('submitHelp')}</p>
        </div>
      )}
      {live && request.state !== 'submitted' && isCoord && (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            act(`/api/withdrawals/${encodeURIComponent(request.id)}`, {
              action: 'cancel',
            })
          }
        >
          {t('cancel')}
        </Button>
      )}
    </section>
  );
}
