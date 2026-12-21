'use client';

import { useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { channelDisplayName } from '@/lib/whatsapp/channel-management';
import type { NumberRow } from '@/lib/whatsapp/number-overview';
import { waitingFor, type WaitingAnswer } from '@/lib/whatsapp/number-removal';

import { invalidateNumberCaches } from './use-number-hub';

function removalUrl(row: NumberRow, force: boolean): string {
  const base =
    row.provider === 'meta'
      ? '/api/whatsapp/config/meta'
      : row.provider === 'openwa'
        ? `/api/whatsapp/config/openwa/${encodeURIComponent(row.id)}`
        : `/api/whatsapp/config?config_id=${encodeURIComponent(row.id)}`;
  if (!force) return base;
  return `${base}${base.includes('?') ? '&' : '?'}force=1`;
}

/** Asks before a number is taken out of the CRM, and takes it out. */
export function RemoveDialog({
  row,
  owner,
  onClose,
  onRemoved,
  focusAfter,
}: {
  /** The number to remove; null keeps the dialog shut. */
  row: NumberRow | null;
  /** Whose own number it is; null for a company number, or not known. */
  owner: string | null;
  onClose: () => void;
  onRemoved: (row: NumberRow) => void;
  /** Where the focus goes after a removal: its button went with the number. */
  focusAfter: (row: NumberRow) => HTMLElement | null;
}) {
  const t = useTranslations('Settings.numbers');
  const tOwn = useTranslations('Settings.waHub.personal');
  const cancel = useRef<HTMLButtonElement>(null);
  const gone = useRef<NumberRow | null>(null);
  const [busy, setBusy] = useState(false);
  // The server counted messages of customers it has not handled yet: said
  // once, and removed only after a second yes.
  const [waiting, setWaiting] = useState<WaitingAnswer | null>(null);
  const waitingCount = waitingFor(row, waiting);

  function close() {
    gone.current = null;
    setWaiting(null);
    onClose();
  }

  async function remove(target: NumberRow, force: boolean) {
    setBusy(true);
    try {
      const res = await fetch(removalUrl(target, force), { method: 'DELETE' });
      const body = await res.json().catch(() => ({}));
      if (
        res.status === 409 &&
        body?.code === 'messages_waiting' &&
        typeof body?.count === 'number'
      ) {
        setWaiting({ id: target.id, count: body.count });
        return;
      }
      if (!res.ok) {
        toast.error(body?.error || t('removeFailed'));
        return;
      }
      if (
        target.provider === 'openwa' &&
        body?.gatewayCleanup === 'incomplete'
      ) {
        // The row is gone, but the session may still run a browser and
        // hold a working key on the gateway; only the admin can end it.
        toast.warning(t('openwa.gatewayIncomplete'));
      } else {
        toast.success(
          owner
            ? tOwn('removed', { name: owner })
            : t('removed', { name: channelDisplayName(target) })
        );
      }
      invalidateNumberCaches();
      close();
      gone.current = target;
      onRemoved(target);
    } catch {
      toast.error(t('removeFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    // A removal cannot be called back, so the dialog waits for its answer.
    <Dialog
      open={row !== null}
      onOpenChange={(open) => !open && !busy && close()}
    >
      <DialogContent
        initialFocus={cancel}
        finalFocus={() => (gone.current ? focusAfter(gone.current) : true)}
        className="border-border bg-popover text-popover-foreground sm:max-w-md"
      >
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {owner
              ? tOwn('removeTitle', { name: owner })
              : t('removeTitle', { name: row ? channelDisplayName(row) : '' })}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {waitingCount !== null
              ? t('waitingBody', { count: waitingCount })
              : owner
                ? tOwn('removeBody', { name: owner })
                : row?.provider === 'meta'
                  ? t('removeBodyMeta')
                  : row?.provider === 'openwa'
                    ? t('openwa.removeBody')
                    : t('removeBody')}
          </DialogDescription>
          {row ? (
            <p className="text-muted-foreground text-sm">
              {row.conversation_count === null
                ? t('removeChatsUnknown')
                : t('removeChats', { count: row.conversation_count })}
            </p>
          ) : null}
        </DialogHeader>
        <DialogFooter>
          <Button ref={cancel} variant="ghost" onClick={close} disabled={busy}>
            {t('cancel')}
          </Button>
          <Button
            variant="destructive"
            onClick={() => row && void remove(row, waitingCount !== null)}
            disabled={busy}
          >
            {busy ? <Loader2 className="size-4 animate-spin" /> : null}
            {waitingCount !== null ? t('removeAnyway') : t('remove')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
