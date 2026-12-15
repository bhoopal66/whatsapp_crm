'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';

import { useAuth } from '@/hooks/use-auth';
import { cn } from '@/lib/utils';
import { NAV_PREFETCH } from './nav-items';

/**
 * The person's picture and name, in the top bar and on the profile card
 * at the foot of the sidebar: a click opens their profile. It was a menu
 * that only repeated Profile and Sign out (2026-12-15); signing out is
 * the icon on that card (sign-out-button.tsx). A bank guest's one
 * settings section is Workspaces.
 */
export function ProfileLink({
  children,
  className,
  onClick,
}: {
  children: ReactNode;
  className?: string;
  /** The phone drawer closes itself: /settings may already be open. */
  onClick?: () => void;
}) {
  const t = useTranslations('Sidebar');
  const { isBankGuest } = useAuth();
  const label = isBankGuest ? t('openWorkspaces') : t('openProfile');
  return (
    <Link
      href={isBankGuest ? '/settings?tab=workspaces' : '/settings?tab=profile'}
      prefetch={NAV_PREFETCH}
      onClick={onClick}
      title={label}
      className={cn(
        'focus-visible:ring-ring flex items-center transition-colors focus-visible:ring-2 focus-visible:outline-none',
        className
      )}
    >
      {children}
      <span className="sr-only">{label}</span>
    </Link>
  );
}
