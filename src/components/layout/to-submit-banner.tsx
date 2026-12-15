'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import { startLiveRead } from '@/lib/realtime/catch-up';
import {
  byBank,
  waited,
  type ToSubmitBannerData,
} from '@/lib/staff-alerts/to-submit';
import { createClient } from '@/lib/supabase/client';

const EVERY_MS = 5 * 60_000;

/**
 * Cases that stay in To submit (migration 438), in the shell's flow above
 * the page: a coordinator sees their banks' cases, an owner or admin the
 * ones that have waited longest. `to_submit_banner` decides who sees what.
 * It cannot be closed: it goes when the cases move on.
 */
export function ToSubmitBanner() {
  const t = useTranslations('ToSubmitBanner');
  const { accountId, accountRole, user } = useAuth();
  // Whose answer it is: another workspace's is never shown here.
  const whose =
    accountId && user && accountRole && hasMinRole(accountRole, 'agent')
      ? `${accountId}:${user.id}`
      : null;
  const [read, setRead] = useState<{
    whose: string;
    at: Date;
    banner: ToSubmitBannerData | null;
  } | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!whose) return;
    const live = startLiveRead({
      read: async () => {
        const { data, error } = await createClient().rpc('to_submit_banner');
        if (error) throw error;
        return data as ToSubmitBannerData | null;
      },
      apply: (banner) => {
        setRead({ whose, at: new Date(), banner });
        // The list went with its cases: it does not come back by itself.
        if (!banner) setOpen(false);
      },
    });
    const timer = setInterval(() => {
      if (!document.hidden) live.refresh();
    }, EVERY_MS);
    return () => {
      clearInterval(timer);
      live.stop();
    };
  }, [whose]);

  const banner = read && read.whose === whose ? read.banner : null;
  if (!read || !banner) return null;

  return (
    <div
      role="status"
      className="bg-warning-soft text-foreground flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 text-sm sm:px-6"
    >
      <p className="min-w-0 flex-1 basis-48">
        {t(banner.admin ? 'admin' : 'coordinator', {
          n: banner.cases.length,
          over: banner.over,
        })}
      </p>
      <Button size="sm" onClick={() => setOpen(true)}>
        {t('show')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
          </DialogHeader>
          {byBank(banner.cases).map(({ bank, cases }) => (
            <section key={bank} className="min-w-0">
              <h3 className="text-muted-foreground mb-1 text-xs font-medium">
                {bank || t('noBank')} ({cases.length})
              </h3>
              <ul>
                {cases.map((c) => {
                  const w = waited(c.since, read.at);
                  return (
                    <li key={c.id}>
                      <Link
                        href={`/cases/${c.id}`}
                        onClick={() => setOpen(false)}
                        className="hover:bg-muted flex items-baseline justify-between gap-3 rounded-md px-2 py-1.5"
                      >
                        <span className="min-w-0 truncate">{c.company}</span>
                        <span className="text-muted-foreground shrink-0 text-xs">
                          {t(w.unit, { n: w.n })}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </DialogContent>
      </Dialog>
    </div>
  );
}
