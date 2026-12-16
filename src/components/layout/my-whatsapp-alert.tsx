'use client';

// ============================================================
// Top bar: "WhatsApp disconnected" (migration 190's own numbers).
//
// Someone who linked their own phone learns it dropped only here, not by
// opening Settings → Profile → My WhatsApp. The pill shows while their
// number is not linked (`showMyWhatsAppAlert`) and opens the same
// "Scan again" dialog the card uses. Reads `GET /api/whatsapp/personal`
// like the card: on mount, on coming back to the tab, and every
// `MY_WHATSAPP_ALERT_POLL_MS` while on screen for someone holding a
// number. A bank guest is refused (403) once and never asked again.
// ============================================================

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Smartphone } from 'lucide-react';

import { OpenWAConnectDialog } from '@/components/settings/openwa-connect-dialog';
import { usePageVisible } from '@/hooks/use-page-visible';
import { invalidateCached } from '@/lib/client-cache';
import {
  OPENWA_PERSONAL_BASE,
  openwaSessionUrls,
} from '@/lib/whatsapp/openwa-connect';
import {
  myWhatsAppAlertPollMs,
  parsePersonalNumberInfo,
  showMyWhatsAppAlert,
  type PersonalNumberInfo,
} from '@/lib/whatsapp/my-whatsapp';

/** The pill itself: pure markup, so a server render can test it. */
export function MyWhatsAppAlertPill({ onClick }: { onClick: () => void }) {
  const t = useTranslations('Header');
  const hint = t('myWhatsAppDisconnectedHint');
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={hint}
      title={hint}
      className="bg-destructive-soft text-destructive ring-destructive/40 hover:bg-destructive/15 focus-visible:ring-destructive inline-flex h-9 shrink-0 items-center gap-2 rounded-full px-2.5 text-xs font-semibold ring-1 transition-colors focus-visible:ring-2 focus-visible:outline-none motion-safe:animate-[wa-alert-nudge_6s_ease-in-out_infinite] sm:px-3"
    >
      <span className="relative flex size-2.5" aria-hidden>
        <span className="bg-destructive absolute inline-flex size-full rounded-full opacity-75 motion-safe:animate-ping" />
        <span className="bg-destructive relative inline-flex size-2.5 rounded-full" />
      </span>
      <Smartphone className="size-4" aria-hidden />
      <span className="hidden whitespace-nowrap sm:inline">
        {t('myWhatsAppDisconnected')}
      </span>
    </button>
  );
}

export function MyWhatsAppAlert() {
  const visible = usePageVisible();
  const [info, setInfo] = useState<PersonalNumberInfo | null>(null);
  // OpenWA's live word for the number; null when it could not be read.
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  // The number the "Scan again" dialog is open for.
  const [relinkId, setRelinkId] = useState<string | null>(null);

  // One read at a time. Focus, tab-visible and the poll drop theirs while
  // one is running; a connect asks for one more after it (`again`).
  const inFlight = useRef(false);
  const again = useRef(false);
  // Reads never overlap, so no answer can be overtaken by a newer one;
  // the only stale answer is one that lands after unmount. A flag, not
  // the card's sequence number: React's dev remount would otherwise drop
  // the first read's answer while that read still holds `inFlight`.
  const alive = useRef(false);
  // A 403 (a bank guest) is final for this page.
  const refused = useRef(false);

  const readOnce = useCallback(async () => {
    try {
      const res = await fetch(OPENWA_PERSONAL_BASE, { cache: 'no-store' });
      const body = await res.json().catch(() => null);
      if (!alive.current) return;
      if (res.status === 403) {
        refused.current = true;
        setInfo(null);
        setLiveStatus(null);
        return;
      }
      const next = res.ok ? parsePersonalNumberInfo(body) : null;
      // A failed read keeps what is shown.
      if (!next) return;
      let live: string | null = null;
      if (next.number) {
        const answer = await fetch(
          openwaSessionUrls(OPENWA_PERSONAL_BASE).status(next.number.id),
          { cache: 'no-store' }
        )
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        if (!alive.current) return;
        live = typeof answer?.status === 'string' ? answer.status : null;
      }
      setInfo(next);
      setLiveStatus(live);
    } catch {
      // Offline or the route is down: keep what is shown.
    }
  }, []);

  const load = useCallback(
    async (force = false) => {
      if (refused.current) return;
      if (inFlight.current) {
        if (force) again.current = true;
        return;
      }
      inFlight.current = true;
      try {
        do {
          again.current = false;
          await readOnce();
        } while (again.current && !refused.current);
      } finally {
        inFlight.current = false;
      }
    },
    [readOnce]
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // On mount and whenever the tab comes back on screen.
  useEffect(() => {
    if (visible) void load();
  }, [visible, load]);

  useEffect(() => {
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  const pollMs = myWhatsAppAlertPollMs(info, visible);
  useEffect(() => {
    if (pollMs === null) return;
    const timer = setInterval(() => void load(), pollMs);
    return () => clearInterval(timer);
  }, [pollMs, load]);

  const onNumberChanged = useCallback(() => {
    invalidateCached('whatsapp-channels:');
    void load(true);
  }, [load]);

  const number = info?.number ?? null;
  const show = number !== null && showMyWhatsAppAlert(info, liveStatus);

  return (
    <>
      {show && <MyWhatsAppAlertPill onClick={() => setRelinkId(number.id)} />}
      <OpenWAConnectDialog
        open={relinkId !== null}
        onOpenChange={(o) => {
          if (!o) setRelinkId(null);
        }}
        onChanged={onNumberChanged}
        baseUrl={OPENWA_PERSONAL_BASE}
        relinkConfigId={relinkId}
      />
    </>
  );
}
