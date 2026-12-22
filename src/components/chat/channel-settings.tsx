'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  Eye,
  Lock,
  Megaphone,
  MessageSquareLock,
  Pencil,
  Settings,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { useAuth } from '@/hooks/use-auth';
import { useChatPermissions } from '@/hooks/use-chat-permissions';
import {
  canDeleteChannel,
  setChannelArchived,
  setMuted,
  updateChannel,
  type ChannelWithMembership,
} from '@/lib/chat';
import {
  CHANNEL_NAME_MAX,
  CHANNEL_TOPIC_MAX,
  normalizeChannelName,
} from '@/lib/chat/compose';
import { channelRuleActions } from '@/lib/chat/channel-rules';
import { channelTypeOffer } from '@/lib/chat/channel-type';
import { offersChannelDelete } from '@/lib/chat/delete-channel';
import type { NewChannelType } from '@/lib/chat/new-channel';
import {
  channelAdminErrorKey,
  channelEditInput,
  channelSettingsActions,
  chatErrorKey,
  muteAction,
} from '@/lib/chat/view';

import { useChatWorkspaceContext } from './chat-context';
import { DeleteChannelForm } from './delete-channel-form';
import {
  ChannelAudienceForm,
  ChannelPolicyForm,
} from './channel-rules-dialogs';
import { ChannelTypeForm } from './channel-type-form';
import { GREEN_BUTTON } from './dm-picker';

/**
 * The channel header's settings (091): the viewer's own Mute / Unmute on
 * any channel or DM they belong to (muteAction), then rename and
 * re-topic, posting permissions and (team channels) who can see it, the
 * change of type (468, workspace owner or admin), archive and unarchive,
 * each offered only where channelSettingsActions, channelRuleActions and
 * channelTypeOffer allow; the database decides. A write reloads the
 * channel list here, and realtime reloads everyone else's. Delete
 * (172) sits apart at the end, and only the database's own answer shows
 * it: a creator who no longer manages the channel still gets this menu.
 */
export function ChannelSettingsMenu({
  channel,
  name,
}: {
  channel: ChannelWithMembership;
  name: string;
}) {
  const t = useTranslations('Chat');
  const ws = useChatWorkspaceContext();
  const router = useRouter();
  const { accountRole } = useAuth();
  const [editing, setEditing] = useState(false);
  const { permissions } = useChatPermissions();
  const [rules, setRules] = useState<'policy' | 'audience' | null>(null);
  const [changeTo, setChangeTo] = useState<NewChannelType | null>(null);
  // It has that type now, by this window or by a faster admin's.
  if (changeTo === channel.kind) setChangeTo(null);
  const [confirm, setConfirm] = useState<'archive' | 'unarchive' | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [menuOpens, setMenuOpens] = useState(0);
  const canDelete = useCanDeleteChannel(channel, menuOpens);
  const ctx = {
    kind: channel.kind,
    archived: !!channel.archivedAt,
    myRole: channel.membership?.role ?? null,
    accountRole,
  };
  const can = channelSettingsActions(ctx);
  const canRules = channelRuleActions(ctx);
  const toType = channelTypeOffer(ctx, permissions.can);
  const mute = muteAction(channel.membership);
  const manages = can.edit || can.archive || can.unarchive;
  if (!manages && !mute && !canDelete) return null;

  const toggleMute = async (muted: boolean) => {
    try {
      await setMuted(ws.sb, channel.id, muted);
      toast.success(t(muted ? 'mute.muted' : 'mute.unmuted'));
      // The row's switch and the counts; realtime catches up the rest.
      await Promise.all([ws.reloadChannels(), ws.refreshUnread()]);
    } catch (err) {
      toast.error(t(`errors.${chatErrorKey(err)}`));
    }
  };

  const setArchived = async (archived: boolean) => {
    setConfirm(null);
    try {
      await setChannelArchived(ws.sb, channel.id, archived);
      toast.success(t(archived ? 'settings.archived' : 'settings.unarchived'));
      await ws.reloadChannels();
    } catch (err) {
      toast.error(
        t(channelAdminErrorKey(archived ? 'archive' : 'unarchive', err))
      );
    }
  };

  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) setMenuOpens((n) => n + 1);
        }}
      >
        <DropdownMenuTrigger
          aria-label={t('settings.menu')}
          title={t('settings.menu')}
          className="hover:bg-muted flex size-7 shrink-0 items-center justify-center rounded-md"
        >
          <Settings className="size-4" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-52">
          {mute && (
            <DropdownMenuItem onClick={() => void toggleMute(mute === 'mute')}>
              {mute === 'mute' ? <BellOff aria-hidden /> : <Bell aria-hidden />}
              {t(`mute.${mute}`, { kind: channel.kind })}
            </DropdownMenuItem>
          )}
          {mute && manages && <DropdownMenuSeparator />}
          {can.edit && (
            <DropdownMenuItem onClick={() => setEditing(true)}>
              <Pencil aria-hidden />
              {t('settings.edit')}
            </DropdownMenuItem>
          )}
          {canRules.policy && (
            <DropdownMenuItem onClick={() => setRules('policy')}>
              <MessageSquareLock aria-hidden />
              {t('rules.policyMenu')}
            </DropdownMenuItem>
          )}
          {canRules.audience && (
            <DropdownMenuItem onClick={() => setRules('audience')}>
              <Eye aria-hidden />
              {t('rules.audienceMenu')}
            </DropdownMenuItem>
          )}
          {toType && (
            <DropdownMenuItem onClick={() => setChangeTo(toType)}>
              {toType === 'private' ? (
                <Lock aria-hidden />
              ) : (
                <Megaphone aria-hidden />
              )}
              {t(`type.${toType}.menu`)}
            </DropdownMenuItem>
          )}
          {can.archive && (
            <DropdownMenuItem
              variant="destructive"
              onClick={() => setConfirm('archive')}
            >
              <Archive aria-hidden />
              {t('settings.archive')}
            </DropdownMenuItem>
          )}
          {can.unarchive && (
            <DropdownMenuItem onClick={() => setConfirm('unarchive')}>
              <ArchiveRestore aria-hidden />
              {t('settings.unarchive')}
            </DropdownMenuItem>
          )}
          {canDelete && (mute || manages) && <DropdownMenuSeparator />}
          {canDelete && (
            <DropdownMenuItem
              variant="destructive"
              onClick={() => setDeleting(true)}
            >
              <Trash2 aria-hidden />
              {t('settings.delete')}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent className="sm:max-w-md">
          {editing && (
            <EditChannelForm
              channel={channel}
              onDone={() => setEditing(false)}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={rules !== null}
        onOpenChange={(open) => !open && setRules(null)}
      >
        <DialogContent className="sm:max-w-md">
          {rules === 'policy' && (
            <ChannelPolicyForm
              channel={channel}
              onDone={() => setRules(null)}
            />
          )}
          {rules === 'audience' && (
            <ChannelAudienceForm
              channel={channel}
              onDone={() => setRules(null)}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={changeTo !== null}
        onOpenChange={(open) => !open && setChangeTo(null)}
      >
        <DialogContent className="sm:max-w-lg">
          {changeTo && (
            <ChannelTypeForm
              channel={channel}
              name={name}
              to={changeTo}
              onDone={() => setChangeTo(null)}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog
        open={deleting}
        onOpenChange={(open) => {
          if (!deleteBusy) setDeleting(open);
        }}
      >
        <DialogContent className="sm:max-w-md">
          {deleting && (
            <DeleteChannelForm
              sb={ws.sb}
              channel={channel}
              busy={deleteBusy}
              setBusy={setDeleteBusy}
              onCancel={() => setDeleting(false)}
              onDeleted={() => {
                // Realtime's echo reloads the list too, so a failure is harmless.
                void ws.reloadChannels().catch(() => {});
                setDeleting(false);
                router.push('/chat');
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={t(
          confirm === 'unarchive'
            ? 'settings.unarchiveTitle'
            : 'settings.archiveTitle',
          { name }
        )}
        description={t(
          confirm === 'unarchive'
            ? 'settings.unarchiveBody'
            : 'settings.archiveBody'
        )}
        cancelLabel={t('settings.cancel')}
        confirmLabel={t(
          confirm === 'unarchive'
            ? 'settings.unarchiveConfirm'
            : 'settings.archiveConfirm'
        )}
        onConfirm={() => void setArchived(confirm !== 'unarchive')}
        destructive={confirm !== 'unarchive'}
      />
    </>
  );
}

/**
 * The database's answer for this channel, asked when the channel changes
 * and each time the menu opens (`asks`), never per message. No while
 * unanswered, and an answer about another channel is not used.
 */
function useCanDeleteChannel(
  channel: ChannelWithMembership,
  asks: number
): boolean {
  const { sb } = useChatWorkspaceContext();
  const { id, kind } = channel;
  const offered = offersChannelDelete(kind);
  const [answer, setAnswer] = useState<{ id: string; can: boolean } | null>(
    null
  );
  useEffect(() => {
    if (!offered) return;
    let off = false;
    void canDeleteChannel(sb, id).then((can) => {
      if (!off) setAnswer({ id, can });
    });
    return () => {
      off = true;
    };
  }, [sb, id, offered, asks]);
  return offered && answer?.id === id && answer.can;
}

/** Rename and re-topic. A kept field is sent as null, a cleared topic as ''. */
function EditChannelForm({
  channel,
  onDone,
}: {
  channel: ChannelWithMembership;
  onDone: () => void;
}) {
  const t = useTranslations('Chat');
  const ws = useChatWorkspaceContext();
  const [name, setName] = useState(channel.name ?? '');
  const [topic, setTopic] = useState(channel.topic ?? '');
  const [busy, setBusy] = useState(false);
  const [takenByServer, setTakenByServer] = useState(false);
  const input = channelEditInput({ name, topic }, channel, ws.channels ?? []);
  const taken = input === 'taken' || takenByServer;
  const nameError = taken
    ? t('errors.duplicateName')
    : input === 'empty'
      ? t('settings.nameEmpty')
      : null;

  const save = async () => {
    if (typeof input === 'string' || takenByServer || busy) return;
    setBusy(true);
    try {
      await updateChannel(ws.sb, { channelId: channel.id, ...input });
      toast.success(t('settings.saved'));
      await ws.reloadChannels();
      onDone();
    } catch (err) {
      const key = channelAdminErrorKey('edit', err);
      if (key === 'errors.duplicateName') setTakenByServer(true);
      else toast.error(t(key));
      setBusy(false);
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
        <DialogTitle>{t('settings.editTitle')}</DialogTitle>
        <DialogDescription>{t('settings.editBody')}</DialogDescription>
      </DialogHeader>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="channel-settings-name">{t('settings.name')}</Label>
          <Input
            id="channel-settings-name"
            value={name}
            onChange={(e) => {
              setName(normalizeChannelName(e.target.value));
              setTakenByServer(false);
            }}
            maxLength={CHANNEL_NAME_MAX}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={
              nameError ? 'channel-settings-name-error' : undefined
            }
            autoComplete="off"
            autoFocus
          />
          {nameError && (
            <p
              id="channel-settings-name-error"
              className="text-destructive text-xs"
              role="alert"
            >
              {nameError}
            </p>
          )}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="channel-settings-topic">
            {t('settings.topic')}{' '}
            <span className="text-muted-foreground font-normal">
              {t('settings.optional')}
            </span>
          </Label>
          <Input
            id="channel-settings-topic"
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            maxLength={CHANNEL_TOPIC_MAX}
            placeholder={t('settings.topicPlaceholder')}
            aria-describedby="channel-settings-topic-hint"
            autoComplete="off"
          />
          <p
            id="channel-settings-topic-hint"
            className="text-muted-foreground text-xs"
          >
            {t('settings.topicHint')}
          </p>
        </div>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          {t('settings.cancel')}
        </Button>
        <Button
          type="submit"
          className={GREEN_BUTTON}
          disabled={typeof input === 'string' || takenByServer || busy}
        >
          {busy ? t('settings.saving') : t('settings.save')}
        </Button>
      </DialogFooter>
    </form>
  );
}
