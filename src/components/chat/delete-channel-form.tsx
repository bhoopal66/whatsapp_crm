'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import type { SupabaseClient } from '@supabase/supabase-js';

import { Button } from '@/components/ui/button';
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { deleteChannel } from '@/lib/chat/api';
import { confirmDeletable } from '@/lib/chat/delete-channel';
import { chatErrorKey } from '@/lib/chat/view';

/**
 * The permanent delete of a team or private channel (172), inside a
 * Dialog: from the channel's own settings, and in Settings → Team chat
 * for a private channel the admin is not in (450). The exact name must be
 * typed, as the database checks it. Only the delete is inside the try:
 * once it has happened, a failed reload must not read as a failed delete.
 */
export function DeleteChannelForm({
  sb,
  channel,
  busy,
  setBusy,
  onCancel,
  onDeleted,
}: {
  sb: SupabaseClient;
  channel: { id: string; name: string | null };
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const t = useTranslations('Chat');
  const [typed, setTyped] = useState('');
  const ready = confirmDeletable(typed, channel.name);

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      await deleteChannel(sb, { channelId: channel.id, confirmName: typed });
    } catch (err) {
      toast.error(t(`errors.${chatErrorKey(err)}`));
      setBusy(false);
      return;
    }
    toast.success(t('settings.deleted'));
    setBusy(false);
    onDeleted();
  };

  return (
    <form
      className="contents"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          {t('settings.deleteTitle', { name: channel.name ?? '' })}
        </DialogTitle>
        <DialogDescription>{t('settings.deleteBody')}</DialogDescription>
      </DialogHeader>
      <div className="space-y-1.5">
        <Label htmlFor="channel-delete-name">
          {t('settings.deleteTypeName')}
        </Label>
        <p className="bg-card-2 rounded-md px-2 py-1 font-mono text-sm break-all select-all">
          {channel.name}
        </p>
        <Input
          id="channel-delete-name"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoFocus
        />
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
        >
          {t('settings.cancel')}
        </Button>
        <Button type="submit" variant="destructive" disabled={!ready || busy}>
          {busy ? t('settings.deleting') : t('settings.deleteConfirm')}
        </Button>
      </DialogFooter>
    </form>
  );
}
