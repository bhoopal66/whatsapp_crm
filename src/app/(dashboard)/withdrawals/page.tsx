'use client';

/**
 * Case questions (migration 427): every question the withdrawal agents and
 * the 9 o'clock follow-up agent put to me, answered here. On a follow-up
 * question the RO or team leader can also give the customer's expected
 * return date, and a team leader verifies a recorded call after listening
 * to it on the call's own page. The server decides who may.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

interface MyQuestion {
  id: string;
  case_id: string;
  purpose: string;
  asked_role: string;
  question: string;
  created_at: string;
  check_id: string | null;
  submission_ref: string | null;
  bank_code: string | null;
  recording_pending: boolean | null;
  call_id: string | null;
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

function QuestionCard({ q, onDone }: { q: MyQuestion; onDone: () => void }) {
  const t = useTranslations('Withdrawals');
  const [answer, setAnswer] = useState('');
  const [returnOn, setReturnOn] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (url: string, body: unknown, done = false) => {
    setBusy(true);
    const err = await post(url, body);
    setBusy(false);
    if (err) toast.error(err === 'error' ? t('failed') : err);
    else {
      toast.success(t('saved'));
      if (done) onDone();
    }
  };
  const followup = q.check_id !== null;
  return (
    <li className="bg-card space-y-2 rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge variant="outline">{t(`purpose.${q.purpose}`)}</Badge>
        <Link
          href={`/cases/${q.case_id}`}
          className="text-info hover:underline"
        >
          {q.submission_ref ?? t('openCase')}
          {q.bank_code ? ` · ${q.bank_code}` : ''}
        </Link>
        <span className="text-muted-foreground">
          {new Date(q.created_at).toLocaleString()}
        </span>
      </div>
      <p className="text-sm">{q.question}</p>
      <Textarea
        value={answer}
        onChange={(e) => setAnswer(e.target.value)}
        placeholder={t('answerPlaceholder')}
        maxLength={2000}
      />
      <Button
        size="sm"
        disabled={busy || answer.trim().length < 2}
        onClick={() =>
          run(
            `/api/withdrawals/questions/${encodeURIComponent(q.id)}`,
            { answer },
            true
          )
        }
      >
        {t('answer')}
      </Button>
      {followup && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-2">
          <span className="text-muted-foreground text-xs">
            {t('abroadLabel')}
          </span>
          <Input
            type="date"
            className="w-44"
            value={returnOn}
            onChange={(e) => setReturnOn(e.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !returnOn}
            onClick={() =>
              run(
                `/api/withdrawals/checks/${encodeURIComponent(q.check_id ?? '')}`,
                { action: 'abroad', returnOn }
              )
            }
          >
            {t('abroadSave')}
          </Button>
        </div>
      )}
      {followup && q.recording_pending && q.asked_role === 'team_lead' && (
        <div className="space-y-2 border-t pt-2">
          <p className="text-muted-foreground text-xs">
            {t('verifyHelp')}{' '}
            <Link href="/calls" className="text-info hover:underline">
              {t('openCalls')}
            </Link>
          </p>
          <Input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('verifyNote')}
            maxLength={1000}
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                run(
                  `/api/withdrawals/checks/${encodeURIComponent(q.check_id ?? '')}`,
                  { action: 'verify', verified: true, note }
                )
              }
            >
              {t('verified')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || note.trim().length < 10}
              onClick={() =>
                run(
                  `/api/withdrawals/checks/${encodeURIComponent(q.check_id ?? '')}`,
                  { action: 'verify', verified: false, note }
                )
              }
            >
              {t('notVerified')}
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

export default function WithdrawalsPage() {
  const t = useTranslations('Withdrawals');
  const [rows, setRows] = useState<MyQuestion[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/withdrawals', { cache: 'no-store' });
      if (!res.ok) throw new Error('load');
      const b = (await res.json()) as { questions: MyQuestion[] };
      setRows(b.questions);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4">
      <div>
        <h1 className="text-xl font-semibold">{t('pageTitle')}</h1>
        <p className="text-muted-foreground text-sm">{t('pageHelp')}</p>
      </div>
      {failed && <p className="text-destructive text-sm">{t('failed')}</p>}
      {rows && rows.length === 0 && (
        <p className="text-muted-foreground text-sm">{t('none')}</p>
      )}
      <ul className="space-y-3">
        {(rows ?? []).map((q) => (
          <QuestionCard key={q.id} q={q} onDone={() => void load()} />
        ))}
      </ul>
    </div>
  );
}
