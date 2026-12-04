'use client';

// ============================================================
// "Your WhatsApp is disconnected": the pop-up for a reconnect reminder
// (391, lib/whatsapp/reconnect-reminders.ts).
//
// The cron rings a personal number's holder at 10:00 and 15:00 while the
// number stays down; that bell is easy to miss, so an unread one also
// opens this card over whatever page is open. Which reminder, and when,
// is `reconnectPopup` (lib/whatsapp/reconnect-popup.ts). Rows come from
// one read on load (and after every gap realtime cannot fill), then the
// bell's own realtime channel. Both buttons mark the reminder read, which
// is also what closes the card on the person's other tabs and devices.
//
// It appears while someone may be typing, so it takes focus on itself,
// never on a button (an Enter meant for the composer must not navigate),
// keeps Tab inside, and hands focus back when it closes. It waits out a
// call: at z-[57] it would cover the in-call panel's hang-up and mute.
// ============================================================

import {
  Suspense,
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
} from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { WifiOff } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { useActiveCall } from '@/components/meetings/session/meeting-session-provider';
import { useNotifications } from '@/components/notifications/notifications-provider';
import { useCalls } from '@/components/pbx/call-provider';
import { isRingerBusy } from '@/lib/meetings/invite-ring';
import { startLiveRead } from '@/lib/realtime/catch-up';
import { createClient } from '@/lib/supabase/client';
import { OPENWA_PERSONAL_BASE } from '@/lib/whatsapp/openwa-connect';
import { parsePersonalNumberInfo } from '@/lib/whatsapp/my-whatsapp';
import {
  clearReconnectReminders,
  RECONNECT_GATE_START,
  RECONNECT_HREF,
  RECONNECT_SEED_LIMIT,
  applyReminderChange,
  gateNumberState,
  pendingReminder,
  readWanted,
  reconnectGate,
  reconnectCallBusy,
  reconnectHeldBack,
  reconnectPopup,
  reminderNumberName,
  remindersAnswered,
  trappedFocusIndex,
  type NumberState,
} from '@/lib/whatsapp/reconnect-popup';
import type { Notification } from '@/types';

export interface ReconnectReminderCardViewProps {
  /** The number as the bell names it, never a whole phone number. */
  name: string;
  onReconnect: () => void;
  onLater: () => void;
}

/** The card itself: pure markup, so a server render can test it. */
export function ReconnectReminderCardView({
  name,
  onReconnect,
  onLater,
}: ReconnectReminderCardViewProps) {
  const t = useTranslations('ReconnectReminder');
  const titleId = useId();
  const bodyId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  // Focus on the card itself: someone typing when it appears must not
  // press "Reconnect now" with their next Enter. Closing gives focus
  // back to where it was, if that is still on the page.
  useEffect(() => {
    const before =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  // aria-modal: Tab and Shift+Tab go round the card's buttons, never to
  // the page behind; Escape is "Later", as for any dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const box = dialogRef.current;
      if (!box) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        // Heard on window in the capture phase, before any dialog
        // underneath (base-ui listens on document): one Escape answers
        // this card and closes nothing behind it.
        e.stopPropagation();
        onLater();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = Array.from(
        box.querySelectorAll<HTMLElement>('button:not([disabled])')
      );
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = trappedFocusIndex(items.length, at, e.shiftKey);
      e.preventDefault();
      if (next >= 0) items[next].focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onLater]);

  return (
    <div
      data-reconnect-reminder
      className="bg-overlay motion-safe:animate-in motion-safe:fade-in-0 fixed inset-0 z-[57] flex items-center justify-center p-4"
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        className="bg-card text-card-foreground ring-foreground/10 motion-safe:animate-in motion-safe:zoom-in-95 w-full max-w-sm rounded-2xl p-5 shadow-xl ring-1 outline-none"
      >
        <div className="flex items-start gap-3">
          <span className="bg-destructive-soft text-destructive flex size-10 shrink-0 items-center justify-center rounded-full">
            <WifiOff className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 space-y-1">
            <h2 id={titleId} className="text-base font-semibold">
              {t('title')}
            </h2>
            <p
              id={bodyId}
              className="text-muted-foreground text-sm break-words"
            >
              {name ? t('body', { name }) : t('bodyGeneric')}
            </p>
          </div>
        </div>
        <div className="bg-card-2 mt-4 rounded-xl px-3 py-2.5 text-sm">
          <p className="font-medium">{t('stepsTitle')}</p>
          <p className="text-muted-foreground mt-0.5">{t('steps')}</p>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onLater}
            className="border-input hover:bg-muted inline-flex h-9 items-center justify-center rounded-lg border px-4 text-sm font-medium"
          >
            {t('later')}
          </button>
          <button
            type="button"
            onClick={onReconnect}
            className="bg-primary text-primary-foreground hover:bg-primary/90 inline-flex h-9 items-center justify-center gap-2 rounded-lg px-4 text-sm font-medium"
          >
            {t('reconnect')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** The saved status of the active workspace's own number. */
async function readNumberState(): Promise<NumberState> {
  try {
    const res = await fetch(OPENWA_PERSONAL_BASE, { cache: 'no-store' });
    if (res.status === 403) return 'linked';
    if (!res.ok) return 'unknown';
    const info = parsePersonalNumberInfo(await res.json().catch(() => null));
    if (!info) return 'unknown';
    // No number any more: nothing left to reconnect.
    if (!info.number) return 'linked';
    return info.number.status === 'connected' ? 'linked' : 'down';
  } catch {
    return 'unknown';
  }
}

function ReconnectReminderPopupInner() {
  const router = useRouter();
  const pathname = usePathname();
  const tab = useSearchParams()?.get('tab') ?? null;
  const { user, activeWorkspaceId } = useAuth();
  const { onChange, onStatus, markRead } = useNotifications();
  const userId = user?.id ?? null;
  const [rows, setRows] = useState<readonly Notification[]>([]);
  // The number's state, per reminder and round (see reconnectGate).
  const [gate, dispatch] = useReducer(reconnectGate, RECONNECT_GATE_START);
  const active = useActiveCall();
  const calls = useCalls();
  const callActive = reconnectCallBusy(
    isRingerBusy(active?.call.phase ?? null, null),
    calls
  );
  const held = reconnectHeldBack({ pathname, tab, callActive });

  useEffect(() => dispatch({ type: 'held', held }), [held]);

  useEffect(
    () =>
      onChange((change) =>
        setRows((prev) => applyReminderChange(prev, change))
      ),
    [onChange]
  );

  // Read on load, then again after every gap realtime cannot fill.
  useEffect(() => {
    if (!userId) return;
    const live = startLiveRead({
      read: async () => {
        const { data, error } = await createClient()
          .from('notifications')
          .select('*')
          .eq('user_id', userId)
          .eq('type', 'whatsapp_reconnect_reminder')
          .is('read_at', null)
          .order('created_at', { ascending: false })
          .limit(RECONNECT_SEED_LIMIT);
        if (error) throw error;
        return (data ?? []) as Notification[];
      },
      apply: (seed) => setRows(seed),
    });
    const stopStatus = onStatus(live.onStatus);
    window.addEventListener('online', live.catchUp);
    return () => {
      window.removeEventListener('online', live.catchUp);
      stopStatus();
      live.stop();
    };
  }, [userId, onStatus]);

  // Whether the number is still down, asked again for each reminder and
  // each time the card is about to show after a hold: a read from before
  // must not claim a phone linked since is disconnected.
  const pendingId = pendingReminder(rows, activeWorkspaceId)?.id ?? null;
  const want = readWanted(gate, pendingId, held);
  const wantId = want?.reminderId ?? null;
  const wantRound = want?.round ?? null;
  useEffect(() => {
    if (wantId === null || wantRound === null) return;
    let stale = false;
    void readNumberState().then((state) => {
      if (!stale) {
        dispatch({ type: 'read', reminderId: wantId, round: wantRound, state });
      }
    });
    return () => {
      stale = true;
    };
  }, [wantId, wantRound]);

  // A read that finds the phone linked again clears the bell as well:
  // otherwise it keeps "Reconnect your WhatsApp" until Settings → Profile.
  const linkedFor =
    gateNumberState(gate, pendingId) === 'linked' ? pendingId : null;
  useEffect(() => {
    if (linkedFor === null || !userId || !activeWorkspaceId) return;
    void clearReconnectReminders(createClient(), userId, activeWorkspaceId);
  }, [linkedFor, userId, activeWorkspaceId]);

  const shown = reconnectPopup(rows, {
    activeWorkspaceId,
    pathname,
    tab,
    callActive,
    numberState: gateNumberState(gate, pendingId),
  });

  function answer(row: Notification) {
    const ids = remindersAnswered(rows, row);
    setRows((prev) => prev.filter((n) => !ids.includes(n.id)));
    // The shown one through the bell, so its row reads at once; older
    // ones in one write, which the bell then hears over realtime.
    void markRead(row.id);
    const older = ids.filter((id) => id !== row.id);
    if (older.length === 0) return;
    void createClient()
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .in('id', older)
      .is('read_at', null)
      .then(
        () => {},
        () => {}
      );
  }

  if (!shown) return null;

  return (
    <ReconnectReminderCardView
      name={reminderNumberName(shown)}
      onReconnect={() => {
        answer(shown);
        router.push(RECONNECT_HREF);
      }}
      onLater={() => answer(shown)}
      key={shown.id}
    />
  );
}

/**
 * Mounted once in the dashboard shell. `useSearchParams` needs a
 * Suspense boundary, as BackNavTracker's.
 */
export function ReconnectReminderPopup() {
  return (
    <Suspense fallback={null}>
      <ReconnectReminderPopupInner />
    </Suspense>
  );
}
