'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { cn } from '@/lib/utils';
import {
  isNavItemActive,
  isNavItemVisible,
  NAV_PREFETCH,
  SETTINGS_NAV_ITEM,
} from './nav-items';

/**
 * The gear that opens Settings, an icon on its own. It sits in the top
 * bar and on the profile card at the foot of the sidebar; the menus show
 * Settings nowhere else (see {@link SETTINGS_NAV_ITEM}). Nothing for a
 * bank guest, whose one section is Workspaces in the account menu.
 */
export function SettingsLink({
  className,
  onClick,
}: {
  className?: string;
  /** The phone drawer closes itself: /settings may already be open. */
  onClick?: () => void;
}) {
  const t = useTranslations('Sidebar');
  const pathname = usePathname();
  const { accountRole, profileLoading } = useAuth();
  const { href, labelKey, icon: Icon } = SETTINGS_NAV_ITEM;
  if (!isNavItemVisible(SETTINGS_NAV_ITEM, profileLoading ? null : accountRole))
    return null;

  const label = t(labelKey);
  const active = isNavItemActive(href, pathname);
  return (
    <Link
      href={href}
      prefetch={NAV_PREFETCH}
      onClick={onClick}
      aria-label={label}
      title={label}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'hover:bg-muted hover:text-foreground focus-visible:ring-ring flex h-10 w-10 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none',
        active ? 'text-primary' : 'text-muted-foreground',
        className
      )}
    >
      <Icon className="h-5 w-5" aria-hidden="true" />
    </Link>
  );
}
