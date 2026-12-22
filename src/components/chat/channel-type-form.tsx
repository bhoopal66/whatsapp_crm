'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import {
  channelMembers,
  setChannelKind,
  type ChannelMember,
  type ChannelWithMembership,
} from '@/lib/chat';
import {
  keepCandidates,
  keepChanges,
  guestsInside,
  keepSplit,
  type KeepChanges,
} from '@/lib/chat/channel-type';
import { defaultPosting, type NewChannelType } from '@/lib/chat/new-channel';
import type { ChannelRule } from '@/lib/chat/types';
import { channelAdminErrorKey } from '@/lib/chat/view';

import { useChatWorkspaceContext } from './chat-context';
import { GREEN_BUTTON, PeoplePicker } from './dm-picker';
import { LoadFailed } from './load-failed';

/**
 * Change a channel's type (468). To private, the admin says who stays:
 * whoever is in the channel now is ticked, and everyone else loses it. To
 * an announcement channel, all staff can read it from then on. Nothing can
 * be saved before both the members and the staff list are read: with either
 * missing nobody is ticked, and everybody would be put out.
 */
export function ChannelTypeForm({
  channel,
  name,
  to,
  onDone,
}: {
  channel: ChannelWithMembership;
  name: string;
  to: NewChannelType;
  onDone: () => void;
}) {
  const t = useTranslations('Chat');
  const ws = useChatWorkspaceContext();
  const { accountRole } = useAuth();
  const [members, setMembers] = useState<ChannelMember[] | 'failed' | null>(
    null
  );
  const [changes, setChanges] = useState<KeepChanges>({});
  const [posting, setPosting] = useState<ChannelRule>(defaultPosting(to));
  const [busy, setBusy] = useState(false);

  const { sb, peopleState, refreshPeople } = ws;
  const load = useCallback(
    () =>
      channelMembers(sb, channel.id).then(
        (list) => setMembers(list),
        () => setMembers('failed')
      ),
    [sb, channel.id]
  );
  useEffect(() => {
    void load();
  }, [load]);

  const candidates = useMemo(
    () => keepCandidates(ws.people, ws.userId, accountRole),
    [ws.people, ws.userId, accountRole]
  );
  const needsPeople = to === 'private';
  const failed =
    members === 'failed' || (needsPeople && peopleState === 'failed');
  const loaded =
    Array.isArray(members) && (!needsPeople || peopleState === 'ready')
      ? members
      : null;
  const { staying, leaving } = keepSplit(candidates, loaded ?? [], changes);
  const guestInside =
    to === 'team' && !!loaded?.some((m) => m.role === 'guest');

  const save = async () => {
    if (!loaded || guestInside || busy) return;
    setBusy(true);
    try {
      await setChannelKind(sb, {
        channelId: channel.id,
        kind: to,
        memberIds: needsPeople ? staying : [],
        leavingIds: needsPeople
          ? [...leaving, ...guestsInside(ws.people, loaded)]
          : [],
        posting,
      });
      toast.success(t(`type.${to}.done`));
      await ws.reloadChannels();
      onDone();
    } catch (err) {
      const key = channelAdminErrorKey('edit', err);
      toast.error(t(key));
      setBusy(false);
      // Somebody joined, or another admin was faster: show it as it is now.
      if (key === 'errors.conflict') {
        void load();
        void refreshPeople();
        void ws.reloadChannels();
      }
    }
  };

  return (
    <form
      className="contents"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t(`type.${to}.title`, { name })}</DialogTitle>
        <DialogDescription>{t(`type.${to}.body`)}</DialogDescription>
      </DialogHeader>
      {failed ? (
        <LoadFailed
          message={t('type.loadFailed')}
          onRetry={() => {
            setMembers(null);
            void load();
            if (peopleState !== 'ready') void refreshPeople();
          }}
        />
      ) : !loaded ? (
        <p
          className="text-muted-foreground flex items-center gap-2 py-6 text-sm"
          role="status"
        >
          <Loader2 className="size-4 animate-spin" aria-hidden />
          {t('type.loading')}
        </p>
      ) : guestInside ? (
        <p
          className="bg-warning-soft text-warning rounded-lg px-3 py-2 text-sm"
          role="alert"
        >
          {t('errors.guestsInChannel')}
        </p>
      ) : (
        <div className="space-y-4">
          {to === 'private' && (
            <div className="space-y-1.5">
              <p className="text-sm font-medium">{t('type.keep')}</p>
              <p className="text-muted-foreground text-xs">
                {t('type.keepHint')}
              </p>
              <PeoplePicker
                candidates={candidates}
                picked={staying}
                onChange={(ids) =>
                  setChanges(keepChanges(candidates, loaded, ids))
                }
              />
            </div>
          )}
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-0.5">
              <Label htmlFor="channel-type-posting">
                {t('newChannel.adminsOnly')}
              </Label>
              <p
                id="channel-type-posting-hint"
                className="text-muted-foreground text-xs leading-snug"
              >
                {t('newChannel.adminsOnlyHint')}
              </p>
            </div>
            <Switch
              id="channel-type-posting"
              aria-describedby="channel-type-posting-hint"
              checked={posting === 'admins'}
              onCheckedChange={(on) => setPosting(on ? 'admins' : 'everyone')}
            />
          </div>
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          {t('settings.cancel')}
        </Button>
        <Button
          type="submit"
          className={GREEN_BUTTON}
          disabled={!loaded || guestInside || busy}
        >
          {busy ? t('settings.saving') : t(`type.${to}.confirm`)}
        </Button>
      </DialogFooter>
    </form>
  );
}
