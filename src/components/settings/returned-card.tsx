'use client';

/**
 * Settings -> Staff alerts: the banner that shows each person their own
 * cases in Returned to RO (migration 444). Read and saved through
 * staff_alert_returned_get and _save (owners and admins).
 */
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Pencil } from 'lucide-react';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import {
  RETURNED_TEXT_MAX,
  returnedTextProblem,
  type ReturnedPage,
} from '@/lib/staff-alerts/returned';
import { createClient } from '@/lib/supabase/client';

import { WordingDialog } from './wording-dialog';

const readPage = async (): Promise<ReturnedPage | null> => {
  const { data, error } = await createClient().rpc('staff_alert_returned_get');
  return error ? null : (data as ReturnedPage);
};

export function ReturnedCard() {
  const t = useTranslations('StaffAlerts.returned');
  const tCard = useTranslations('StaffAlerts.toSubmit');
  const tBanner = useTranslations('CaseBanner.returned');
  const { accountId } = useAuth();
  const [page, setPage] = useState<ReturnedPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [wording, setWording] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    void readPage().then((next) => {
      if (cancelled) return;
      setFailed(!next);
      if (next) setPage(next);
    });
    return () => {
      cancelled = true;
    };
  }, [accountId, attempt]);

  if (failed)
    return (
      <div className="bg-card flex flex-wrap items-center gap-3 rounded-lg border p-4 text-sm">
        <p className="text-destructive">{t('loadFailed')}</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setAttempt((n) => n + 1)}
        >
          {tCard('retry')}
        </Button>
      </div>
    );
  if (!page) return null;

  /** Only what is given changes; the card then shows what is there now. */
  const save = async (
    change: { p_enabled: boolean } | { p_banner_text: string }
  ) => {
    const { error } = await createClient().rpc(
      'staff_alert_returned_save',
      change
    );
    if (error) return false;
    const fresh = await readPage();
    setFailed(!fresh);
    if (fresh) setPage(fresh);
    return true;
  };

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    const ok = await save({ p_enabled: enabled });
    setBusy(false);
    if (ok) toast.success(tCard('saved'));
    else toast.error(t('saveFailed'));
  };

  /** Read again first: another admin may have changed the words since. */
  const openWording = async () => {
    setBusy(true);
    const fresh = await readPage();
    setBusy(false);
    if (!fresh) {
      toast.error(t('loadFailed'));
      return;
    }
    setPage(fresh);
    setWording(true);
  };

  // The built-in words with {count} still to fill in, as an admin edits them.
  const standard = tBanner('text', { count: '{count}' });
  const total = page.people.reduce((n, p) => n + p.cases, page.unseen);

  return (
    <section className="bg-card space-y-4 rounded-lg border p-4">
      <div className="flex items-start gap-3">
        <Switch
          checked={page.enabled}
          disabled={busy}
          onCheckedChange={(v) => void toggle(!!v)}
          aria-label={t('enable')}
          className="mt-0.5"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-foreground text-sm font-medium">{t('title')}</h3>
          <p className="text-muted-foreground text-sm">{t('description')}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void openWording()}
        >
          <Pencil />
          {tCard('wording.edit')}
        </Button>
        {page.banner_text ? (
          <span className="text-muted-foreground text-xs">
            {tCard('wording.own')}
          </span>
        ) : null}
      </div>

      {total ? (
        <div className="space-y-1.5">
          <p className="text-sm">{t('now', { n: total })}</p>
          <ul className="flex flex-wrap gap-1.5">
            {page.people.map((p) => (
              <li key={p.user_id}>
                <Badge className="bg-muted text-foreground">
                  {tCard('person', { name: p.full_name ?? '', n: p.cases })}
                </Badge>
              </li>
            ))}
          </ul>
          {page.unseen ? (
            <p className="text-warning text-xs">
              {t('unseen', { n: page.unseen })}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="text-muted-foreground text-sm">{t('none')}</p>
      )}

      {wording ? (
        <WordingDialog
          title={t('wording.title')}
          description={t('wording.description')}
          standard={standard}
          saved={page.banner_text}
          max={RETURNED_TEXT_MAX}
          rows={3}
          placeholders={[{ key: 'count', hint: t('wording.count') }]}
          problem={(text) => {
            const found = returnedTextProblem(text);
            return (
              found &&
              tCard(`wording.problems.${found.problem}`, {
                max: RETURNED_TEXT_MAX,
                token:
                  found.problem === 'unknown' ? `{${found.placeholder}}` : '',
              })
            );
          }}
          preview={(text) => (
            <p
              dir="auto"
              className="bg-warning-soft text-foreground rounded-lg px-4 py-2 text-sm break-words"
            >
              {(text.trim() || standard).replaceAll(
                '{count}',
                tBanner('count', { n: 3 })
              )}
            </p>
          )}
          onSave={(own) => save({ p_banner_text: own ?? '' })}
          onClose={() => setWording(false)}
        />
      ) : null}
    </section>
  );
}
