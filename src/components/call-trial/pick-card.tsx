'use client';

// Which calls the trial takes: two people, how many of each one's newest
// recorded calls, and what that would cost before anything is sent.

import { Loader2, Play } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { aedText, minutesText, usdText } from '@/lib/call-trial/format';
import { estimateCost } from '@/lib/call-trial/prices';
import {
  measuredAnalysis,
  pickable,
  suggestedPeople,
} from '@/lib/call-trial/report';
import {
  DEFAULT_EACH,
  EACH_OPTIONS,
  type TrialOverview,
  type TrialPreview,
} from '@/lib/call-trial/types';

import { send } from './send';

function Picker({
  label,
  value,
  items,
  onChange,
}: {
  label: string;
  value: string;
  items: Record<string, string>;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-muted-foreground text-xs font-medium">{label}</span>
      <Select
        value={value}
        items={items}
        onValueChange={(v: unknown) => {
          if (typeof v === 'string' && v in items) onChange(v);
        }}
      >
        <SelectTrigger className="w-full min-w-0" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Object.entries(items).map(([v, text]) => (
            <SelectItem key={v} value={v}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
}

export function PickCard({
  data,
  running,
  starting,
  onStart,
}: {
  data: TrialOverview;
  running: boolean;
  starting: boolean;
  onStart: (users: string[], each: number) => void;
}) {
  const t = useTranslations('CallTrial.pick');
  const people = useMemo(() => pickable(data.people), [data.people]);
  const [users, setUsers] = useState(() =>
    suggestedPeople(data.people, data.rows)
  );
  const [each, setEach] = useState<number>(DEFAULT_EACH);

  // A start takes calls out of what is left, so it asks again.
  const key = `${users.join(',')}/${each}/${data.rows.length}`;
  const [found, setFound] = useState<{
    key: string;
    preview: TrialPreview | null;
  } | null>(null);
  useEffect(() => {
    if (users.length === 0) return;
    let off = false;
    void send('/api/call-trial', 'POST', {
      action: 'preview',
      users,
      each,
    }).then((res) => {
      if (!off)
        setFound({
          key,
          preview: res?.ok ? (res.body as unknown as TrialPreview) : null,
        });
    });
    return () => {
      off = true;
    };
  }, [key, users, each]);

  if (users.length === 0)
    return (
      <section className="border-border bg-card text-muted-foreground rounded-xl border px-4 py-3 text-sm">
        {t('nobody')}
      </section>
    );

  const preview = found?.key === key ? found.preview : undefined;
  const cost =
    preview &&
    estimateCost(preview.calls, preview.seconds, measuredAnalysis(data.rows));
  // The other box's person is left out, so nobody is picked twice.
  const choices = (without: string | undefined) =>
    Object.fromEntries(
      people
        .filter((p) => p.id !== without)
        .map((p) => [p.id, t('person', { name: p.name, calls: p.calls })])
    );
  const eachItems = Object.fromEntries(
    EACH_OPTIONS.map((n) => [String(n), t('newest', { count: n })])
  );

  return (
    <section className="border-border bg-card space-y-4 rounded-xl border px-4 py-4">
      <div>
        <h2 className="text-sm font-semibold">{t('title')}</h2>
        <p className="text-muted-foreground text-xs">{t('hint')}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Picker
          label={t('first')}
          value={users[0]}
          items={choices(users[1])}
          onChange={(v) => setUsers([v, ...users.slice(1)])}
        />
        {users[1] && (
          <Picker
            label={t('second')}
            value={users[1]}
            items={choices(users[0])}
            onChange={(v) => setUsers([users[0], v])}
          />
        )}
        <Picker
          label={t('each')}
          value={String(each)}
          items={eachItems}
          onChange={(v) => setEach(Number(v))}
        />
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="min-w-0 text-sm" aria-live="polite">
          {preview === undefined ? (
            <span className="text-muted-foreground inline-flex items-center gap-1.5">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              {t('counting')}
            </span>
          ) : !preview || !cost ? (
            <span className="text-destructive">{t('countFailed')}</span>
          ) : preview.calls === 0 ? (
            t('none')
          ) : (
            t.rich('estimate', {
              calls: preview.calls,
              minutes: minutesText(preview.seconds / 60),
              cost: usdText(cost.totalUsd),
              dirhams: aedText(cost.totalUsd),
              b: (text) => (
                <strong className="font-semibold">
                  <bdi>{text}</bdi>
                </strong>
              ),
            })
          )}
        </p>
        <Button
          type="button"
          className="shrink-0"
          disabled={
            !data.key.saved || running || starting || !preview || !preview.calls
          }
          onClick={() => onStart(users, each)}
        >
          {starting ? (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          ) : (
            <Play className="size-4 rtl:rotate-180" aria-hidden />
          )}
          {t('start')}
        </Button>
      </div>
      {!data.key.saved && (
        <p className="text-muted-foreground text-xs">{t('needsKey')}</p>
      )}
    </section>
  );
}
