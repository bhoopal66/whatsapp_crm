'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useCan } from '@/hooks/use-can';
import { rateFromInput, rateText } from '@/lib/cases/commission';

const URL = '/api/cases/config/banks/commission';

type Rate = { code: string; ratePercent: string | null };
type Load =
  | { state: 'loading' }
  | { state: 'missing' }
  | { state: 'failed' }
  | { state: 'ready'; rates: Rate[] };

function parseRates(body: unknown): Rate[] | null {
  const list =
    body && typeof body === 'object'
      ? (body as { rates?: unknown }).rates
      : null;
  if (!Array.isArray(list)) return null;
  return list.map((r) => ({
    code: String((r as { code?: unknown }).code),
    ratePercent: rateText((r as { ratePercent?: unknown }).ratePercent),
  }));
}

/**
 * Settings -> Cases: Taamul's commission rate (%) per bank (migration
 * 411). Owners and admins only; the route and 411's RLS say the same.
 * Without 411 the route answers 503 and the inputs are hidden.
 */
export function BankCommissionCard({
  banks,
}: {
  banks: { code: string; name: string }[];
}) {
  const t = useTranslations('CaseSettings.commission');
  const canEdit = useCan('edit-settings');
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  // What each field shows; a bank not here shows its saved rate.
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [problem, setProblem] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!canEdit) return;
    let off = false;
    void (async () => {
      let next: Load = { state: 'failed' };
      try {
        const res = await fetch(URL, { cache: 'no-store' });
        const rates = res.ok ? parseRates(await res.json()) : null;
        if (res.status === 503) next = { state: 'missing' };
        else if (rates) next = { state: 'ready', rates };
      } catch {
        // stays failed
      }
      if (!off) setLoad(next);
    })();
    return () => {
      off = true;
    };
  }, [canEdit]);

  if (!canEdit || load.state === 'loading') return null;
  if (load.state === 'missing')
    return (
      <p className="text-muted-foreground text-sm">{t('needsMigration')}</p>
    );
  if (load.state === 'failed')
    return (
      <p className="text-destructive text-sm" role="alert">
        {t('loadFailed')}
      </p>
    );

  const saved = (code: string) =>
    load.rates.find((r) => r.code === code)?.ratePercent ?? null;

  async function save(code: string) {
    const raw = typed[code] ?? saved(code) ?? '';
    const rate = rateFromInput(raw);
    if (rate === undefined) {
      setProblem((p) => ({ ...p, [code]: t('invalid') }));
      return;
    }
    setProblem((p) => ({ ...p, [code]: '' }));
    setSaving(code);
    let ok = false;
    try {
      const res = await fetch(URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, ratePercent: rate }),
      });
      if (res.status === 503) {
        setLoad({ state: 'missing' });
        return;
      }
      const body = res.ok ? await res.json().catch(() => null) : null;
      ok = !!body;
      if (ok) {
        const next = rate === null ? null : rateText(rate);
        setLoad((l) =>
          l.state === 'ready'
            ? {
                state: 'ready',
                rates: l.rates.some((r) => r.code === code)
                  ? l.rates.map((r) =>
                      r.code === code ? { ...r, ratePercent: next } : r
                    )
                  : [...l.rates, { code, ratePercent: next }],
              }
            : l
        );
        setTyped((p) => {
          const rest = { ...p };
          delete rest[code];
          return rest;
        });
      }
    } catch {
      // ok stays false
    } finally {
      setSaving(null);
    }
    if (ok) toast.success(t('saved'));
    else toast.error(t('failed'));
  }

  return (
    <Card>
      <CardContent className="space-y-3">
        <div className="space-y-1">
          <p className="text-foreground text-sm font-medium">{t('title')}</p>
          <p className="text-muted-foreground text-sm">{t('help')}</p>
        </div>
        <ul className="divide-border border-border divide-y rounded-lg border">
          {banks.map((b) => {
            const id = `commission-${b.code}`;
            const value = typed[b.code] ?? saved(b.code) ?? '';
            return (
              <li key={b.code} className="space-y-1 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <label
                    htmlFor={id}
                    className="text-foreground min-w-0 flex-1 truncate text-sm"
                  >
                    {b.name}
                    <span className="text-muted-foreground ms-2 text-xs">
                      {t('label')}
                    </span>
                  </label>
                  <Input
                    id={id}
                    type="text"
                    inputMode="decimal"
                    dir="ltr"
                    value={value}
                    onChange={(e) =>
                      setTyped((p) => ({ ...p, [b.code]: e.target.value }))
                    }
                    placeholder={t('placeholder')}
                    className="border-input bg-card dark:bg-input/30 w-28 text-end"
                    disabled={saving === b.code}
                    autoComplete="off"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      saving === b.code ||
                      typed[b.code] === undefined ||
                      typed[b.code].trim() === (saved(b.code) ?? '')
                    }
                    onClick={() => void save(b.code)}
                  >
                    {t('save')}
                  </Button>
                </div>
                {problem[b.code] ? (
                  <p className="text-destructive text-xs" role="alert">
                    {problem[b.code]}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
