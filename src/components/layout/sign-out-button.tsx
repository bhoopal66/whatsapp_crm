'use client';

import { useState } from 'react';
import { Loader2, LogOut } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { useAuth } from '@/hooks/use-auth';
import { cn } from '@/lib/utils';

/**
 * Sign out of this device: an icon beside the gear on the profile card,
 * and nowhere else (the product owner's call, 2026-12-15). It asks
 * first: a slip from the gear would otherwise end the session, and with
 * it every unsent team chat draft (`sweepPerUserBrowserStorage`).
 */
export function SignOutButton({
  className,
  onAsk,
}: {
  className?: string;
  /** The phone drawer closes: its focus trap would hold the question. */
  onAsk?: () => void;
}) {
  const t = useTranslations('Sidebar');
  const { signOut, signingOut } = useAuth();
  const [asking, setAsking] = useState(false);
  const label = t('signOut');
  const Icon = signingOut ? Loader2 : LogOut;
  return (
    <>
      <button
        type="button"
        onClick={() => {
          onAsk?.();
          setAsking(true);
        }}
        disabled={signingOut}
        aria-label={label}
        title={label}
        className={cn(
          'text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring flex h-10 w-10 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none',
          className
        )}
      >
        <Icon
          className={cn(
            'h-5 w-5',
            signingOut ? 'animate-spin' : 'rtl:rotate-180'
          )}
          aria-hidden="true"
        />
      </button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('signOutTitle')}
        description={t('signOutBody')}
        cancelLabel={t('signOutCancel')}
        confirmLabel={label}
        onConfirm={() => {
          setAsking(false);
          void signOut();
        }}
      />
    </>
  );
}
