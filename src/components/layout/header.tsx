'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useAuth } from '@/hooks/use-auth';
import { useTheme } from '@/hooks/use-theme';
import { ArrowLeftRight, LogOut, Menu, Moon, Sun, User } from 'lucide-react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { CommandBarTrigger } from '@/components/command/command-bar-trigger';
import { ModeToggle } from '@/components/layout/mode-toggle';
import { isBankGuest } from '@/lib/auth/roles';
import { MyWhatsAppAlert } from '@/components/layout/my-whatsapp-alert';
import { SettingsLink } from '@/components/layout/settings-link';
import { NotificationBell } from '@/components/notifications/notification-bell';
import { pageTitleKey } from '@/components/layout/page-title';

interface HeaderProps {
  /** Wired to the shell's drawer state. Used only on mobile — the
   *  hamburger button is hidden on lg+. */
  onOpenSidebar?: () => void;
}

import { useTranslations } from 'next-intl';

export function Header({ onOpenSidebar }: HeaderProps) {
  const t = useTranslations('Header');
  const tMode = useTranslations('ModeToggle');
  const { mode, toggleMode } = useTheme();
  const goingTo = mode === 'dark' ? 'light' : 'dark';
  const pathname = usePathname();
  const { profile, signOut } = useAuth();
  const titleKey = pageTitleKey(pathname);
  const guest = !!profile && isBankGuest(profile.account_role);

  const initial =
    profile?.full_name?.charAt(0)?.toUpperCase() ??
    profile?.email?.charAt(0)?.toUpperCase() ??
    'U';

  return (
    <header className="border-border bg-card flex h-14 shrink-0 items-center justify-between gap-2 border-b px-2 sm:gap-3 sm:px-4 lg:px-6">
      <div className="flex min-w-0 items-center gap-1 sm:gap-2">
        {/* Hamburger — mobile only. 44×44 hit target per Apple HIG. */}
        <button
          type="button"
          onClick={onOpenSidebar}
          aria-label={t('openMenu')}
          className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-10 w-10 items-center justify-center rounded-md transition-colors lg:hidden"
        >
          <Menu className="h-5 w-5" />
        </button>
        <h1 className="text-foreground truncate text-base font-semibold sm:text-lg">
          {t(titleKey as string)}
        </h1>
      </div>

      {/* No gaps on a phone: each button is 40px wide as it is, and with
          the gear here a gap would cut the screen's title. */}
      <div className="flex items-center sm:gap-2">
        <CommandBarTrigger />
        {/* Staff only, once the role is known: a bank guest has no
            WhatsApp number of their own, and the alert's read was refused
            (403) on every page they opened. */}
        {profile && !guest && <MyWhatsAppAlert />}
        <NotificationBell />
        {/* Not on a phone: one control more left the screen's title about
            125px, and it read "WhatsApp inb…". The same switch is in the
            account menu there. */}
        <ModeToggle className="hidden sm:flex" />
        <SettingsLink />

        <DropdownMenu>
          <DropdownMenuTrigger className="hover:bg-muted/70 focus:bg-muted/70 data-popup-open:bg-muted/70 flex items-center gap-2 rounded-md px-1 py-1 transition-colors focus:outline-none sm:gap-3 sm:ps-1 sm:pe-3">
            <Avatar className="size-8" aria-hidden>
              {profile?.avatar_url ? (
                <AvatarImage
                  src={profile.avatar_url}
                  alt={profile.full_name ?? t('defaultAvatar')}
                />
              ) : null}
              <AvatarFallback className="bg-primary/10 text-primary text-sm font-medium">
                {initial}
              </AvatarFallback>
            </Avatar>
            <span className="text-foreground sr-only text-sm font-medium sm:not-sr-only">
              {profile?.full_name ?? t('defaultUser')}
            </span>
            <span className="sr-only">{t('openAccountMenu')}</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            sideOffset={6}
            className="bg-popover text-popover-foreground ring-border min-w-56"
          >
            <div className="px-2 py-1.5">
              <p className="text-foreground truncate text-sm font-medium">
                {profile?.full_name ?? t('defaultUser')}
              </p>
              <p className="text-muted-foreground truncate text-xs">
                {profile?.email ?? ''}
              </p>
            </div>
            <DropdownMenuSeparator className="bg-border" />
            {/* A bank guest's one section is Workspaces (no gear for them). */}
            <DropdownMenuItem
              render={
                <Link
                  href={
                    guest ? '/settings?tab=workspaces' : '/settings?tab=profile'
                  }
                  className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                />
              }
            >
              {guest ? (
                <ArrowLeftRight className="size-4" />
              ) : (
                <User className="size-4" />
              )}
              {guest ? t('menuWorkspaces') : t('menuProfile')}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={toggleMode}
              className="text-popover-foreground focus:bg-accent focus:text-accent-foreground sm:hidden"
            >
              {goingTo === 'light' ? (
                <Sun className="size-4" />
              ) : (
                <Moon className="size-4" />
              )}
              {tMode('switchMode', { mode: goingTo })}
            </DropdownMenuItem>
            <DropdownMenuSeparator className="bg-border" />
            <DropdownMenuItem
              onClick={signOut}
              className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
            >
              <LogOut className="size-4 rtl:rotate-180" />
              {t('menuSignOut')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
