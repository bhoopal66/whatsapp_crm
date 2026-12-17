'use client';

// The trial's Together AI key: how to get one, where to paste it, and,
// once saved, since when. It goes to the server and never comes back.

import { ExternalLink, KeyRound, Loader2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import type { TrialOverview } from '@/lib/call-trial/types';

import { send } from './send';

type KeyState = TrialOverview['key'];
type Problem = 'invalid_key' | 'key_refused' | 'unreachable' | 'failed';

function problemOf(code: unknown, status: number): Problem {
  if (code === 'invalid_key' || code === 'key_refused') return code;
  return status === 502 ? 'unreachable' : 'failed';
}

export function KeyCard({
  state,
  onChange,
}: {
  state: KeyState;
  onChange: (next: KeyState) => void;
}) {
  const t = useTranslations('CallTrial.key');
  const format = useFormatter();
  const id = useId();
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [asking, setAsking] = useState(false);

  const change = async (method: 'PUT' | 'DELETE') => {
    setBusy(true);
    setProblem(null);
    const res = await send(
      '/api/call-trial/key',
      method,
      method === 'PUT' ? { key: value } : undefined
    );
    setBusy(false);
    if (!res?.ok || !res.body?.key) {
      setProblem(problemOf(res?.body?.code, res?.status ?? 0));
      return;
    }
    setValue('');
    setEditing(false);
    onChange(res.body.key as KeyState);
    toast.success(t(method === 'PUT' ? 'saved' : 'removed'));
  };

  const error = problem && (
    <p className="text-destructive text-sm" role="alert">
      {t(`problems.${problem}`)}
    </p>
  );

  if (state.saved && !editing)
    return (
      <section className="border-border bg-card space-y-2 rounded-xl border px-4 py-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
          <KeyRound className="text-success size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            {state.savedAt
              ? t('savedOn', {
                  date: format.dateTime(new Date(state.savedAt), {
                    dateStyle: 'medium',
                  }),
                })
              : t('saved')}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              setProblem(null);
              setEditing(true);
            }}
          >
            {t('replace')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => setAsking(true)}
          >
            {t('remove')}
          </Button>
        </div>
        {error}
        <ConfirmDialog
          open={asking}
          onOpenChange={setAsking}
          title={t('removeTitle')}
          description={t('removeText')}
          cancelLabel={t('cancel')}
          confirmLabel={t('remove')}
          destructive
          onConfirm={() => {
            setAsking(false);
            void change('DELETE');
          }}
        />
      </section>
    );

  return (
    <section
      className="border-border bg-card space-y-3 rounded-xl border px-4 py-4"
      aria-labelledby={`${id}-title`}
    >
      <h2
        id={`${id}-title`}
        className="flex items-center gap-2 text-sm font-semibold"
      >
        <KeyRound className="size-4" aria-hidden />
        {t('title')}
      </h2>
      <ol className="text-muted-foreground list-decimal space-y-1 ps-5 text-sm">
        <li>
          {t('stepAccount')}{' '}
          <a
            href="https://api.together.ai"
            target="_blank"
            rel="noreferrer"
            className="text-primary inline-flex items-center gap-1 font-medium hover:underline"
          >
            <bdi>api.together.ai</bdi>
            <ExternalLink className="size-3" aria-hidden />
          </a>
        </li>
        <li>{t('stepCredit')}</li>
        <li>{t('stepKey')}</li>
      </ol>
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim() && !busy) void change('PUT');
        }}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <Label htmlFor={`${id}-key`}>{t('label')}</Label>
          <Input
            id={`${id}-key`}
            type="password"
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </div>
        <Button type="submit" disabled={busy || !value.trim()}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {t(busy ? 'checking' : 'save')}
        </Button>
        {state.saved && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setValue('');
              setProblem(null);
              setEditing(false);
            }}
          >
            {t('cancel')}
          </Button>
        )}
      </form>
      {error}
      <p className="text-muted-foreground text-xs">{t('kept')}</p>
    </section>
  );
}
