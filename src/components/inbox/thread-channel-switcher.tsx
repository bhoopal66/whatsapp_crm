'use client';

// ============================================================
// Which WhatsApp number this chat sends from: the "Sending from … /
// Change number" bar under the thread header's first row, on any chat,
// mid-conversation (migration 061).
//
//   * Automatic (every chat until someone changes it): replies go out
//     on the number the customer last wrote to.
//   * A number: everything in this chat goes out from it until someone
//     switches again.
//
// A person only sees the numbers they may use — every number for an
// admin; otherwise the ones they are allocated to in Settings →
// WhatsApp → Numbers, plus shared ones. The database enforces the same
// rule (`can_use_channel`); this only decides what to offer.
//
// Each switch leaves a note in the thread (`ThreadChannelNote`), for
// whoever reads the chat next.
// ============================================================

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import {
  ArrowRightLeft,
  BadgeCheck,
  Loader2,
  Reply,
  Smartphone,
  type LucideIcon,
} from 'lucide-react';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import {
  channelDisplayName,
  channelNameWithPhone,
  channelPhone,
  isLinkedDeviceNumber,
  usableNumbers,
} from '@/lib/whatsapp/channel-management';
import {
  useAccountNumbers,
  useAllNumberAllocations,
  type AccountNumber,
} from '@/hooks/use-whatsapp-numbers';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { isNumberDown } from '@/lib/whatsapp/stand-in';
import { cn } from '@/lib/utils';
import {
  isRenderedEventKind,
  RENDERED_EVENT_KINDS,
} from '@/lib/insights/tag-note';
import type { ConversationEvent } from '@/types';
import type { ConversationListItem } from '@/lib/inbox/conversations';
import { startLiveRead, type LiveRead } from '@/lib/realtime/catch-up';
import { putConversationSendChannel } from '@/lib/inbox/switch-send-channel';
import { threadTime } from '@/lib/inbox/thread-time';

/**
 * The chat's timeline notes, loaded once per conversation, read again
 * after a gap in realtime and kept live in between. `reload` is for
 * right after this user switched, so their own note appears even if the
 * realtime event is slow.
 */
async function fetchConversationEvents(
  conversationId: string
): Promise<ConversationEvent[]> {
  // Only the kinds the timeline draws; a row of any other kind is never
  // shown.
  const { data, error } = await createClient()
    .from('conversation_events')
    .select('*')
    .eq('conversation_id', conversationId)
    .in('kind', [...RENDERED_EVENT_KINDS])
    .order('created_at', { ascending: true });
  // Thrown, not read as "no notes": the notes on screen stay.
  if (error) throw error;
  return (data ?? []) as ConversationEvent[];
}

export function useConversationEvents(conversationId: string | null) {
  // Tagged with the conversation it describes, so switching chats can
  // never show the previous chat's notes while the new ones load.
  const [state, setState] = useState<{
    conversationId: string | null;
    events: ConversationEvent[];
  }>({ conversationId: null, events: [] });

  // The open chat's read. A chat left behind has stopped its own, so a
  // reload started for it never lands on the next one.
  const liveRef = useRef<LiveRead | null>(null);
  const reload = useCallback(() => liveRef.current?.refresh(), []);

  useEffect(() => {
    if (!conversationId) return;
    const live = startLiveRead({
      read: () => fetchConversationEvents(conversationId),
      apply: (events) => setState({ conversationId, events }),
    });
    liveRef.current = live;
    const supabase = createClient();
    // A unique topic per subscription: realtime-js hands back the SAME
    // channel for a repeated name, and one that is still leaving (a
    // quick A → B → A, or StrictMode's double mount) would be reused,
    // never re-joined, and go silently dead.
    const channel = supabase
      .channel(
        `conversation-events:${conversationId}:${Math.random().toString(36).slice(2)}`
      )
      .on(
        'postgres_changes',
        {
          // An UPDATE too: a reminder to a second person joins the first
          // one's line (442).
          event: '*',
          schema: 'public',
          table: 'conversation_events',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as ConversationEvent;
          if (!isRenderedEventKind(row.kind)) return;
          // A note can arrive while a read is in flight: start this
          // chat's list rather than dropping it, and drop the read,
          // which may be older than this row.
          live.changed();
          setState((prev) => {
            const events =
              prev.conversationId === conversationId ? prev.events : [];
            return {
              conversationId,
              events: events.some((e) => e.id === row.id)
                ? events.map((e) => (e.id === row.id ? row : e))
                : [...events, row],
            };
          });
        }
      )
      .subscribe(live.onStatus);
    return () => {
      live.stop();
      liveRef.current = null;
      void supabase.removeChannel(channel);
    };
  }, [conversationId]);

  const events = useMemo(
    () => (state.conversationId === conversationId ? state.events : []),
    [state, conversationId]
  );
  return { events, reload };
}

interface SwitcherProps {
  /** A list row is enough: the switcher reads only the number columns. */
  conversation: ConversationListItem;
  /** Called after a successful switch, to refresh the timeline notes. */
  onSwitched?: () => void;
  /** The viewer sees this chat only through a coordinator share (133). */
  locked?: boolean;
}

/** The menu's value for "no pin": a radio item needs one. */
const AUTOMATIC = 'automatic';

/**
 * "Sending from {number}" with a filled "Change number" button.
 *
 * The words are part of the control at every width. It used to be a
 * pill among the header's icons, a bare phone icon in a narrow thread
 * and a number without a caption in a wide one, and staff could not
 * find it. Only the number itself is cut when room is short; the tooltip
 * and the menu have it whole.
 */
export function ThreadChannelSwitcher({
  conversation,
  onSwitched,
  locked = false,
}: SwitcherProps) {
  const t = useTranslations('Inbox.channelSwitch');
  const { user, accountRole } = useAuth();
  const [open, setOpen] = useState(false);
  // Read again when the menu opens (through the cache): it says which
  // numbers are disconnected, and a chat can stay open for hours.
  const numbers = useAccountNumbers(true, String(open));
  const allocations = useAllNumberAllocations();

  // The pin as this screen knows it. Seeded from the conversation and
  // re-synced whenever realtime brings a newer row (another agent may
  // switch the same chat), and set optimistically on our own switch.
  const [pin, setPin] = useState<string | null>(
    conversation.send_channel_id ?? null
  );
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setPin(conversation.send_channel_id ?? null);
  }, [conversation.id, conversation.send_channel_id]);

  const isAdmin = !!accountRole && hasMinRole(accountRole, 'admin');
  const options = useMemo(
    () =>
      usableNumbers(
        numbers ?? [],
        allocations ?? [],
        user?.id ?? null,
        isAdmin
        // A company chat never goes out on someone's personal number
        // (191); a personal chat has no switcher at all.
      ).filter((n) => !n.is_personal),
    [numbers, allocations, user?.id, isAdmin]
  );

  // A coordinator who sees the chat only through a share replies on its
  // own number (migration 133); SQL refuses any switch, so none is offered.
  if (locked) return null;
  // One number on the account: there is nothing to switch between.
  if (!numbers || numbers.length < 2) return null;

  const byId = new Map(numbers.map((n) => [n.id, n]));
  const pinned = pin ? byId.get(pin) : undefined;
  const home = conversation.channel_id
    ? byId.get(conversation.channel_id)
    : undefined;
  const current = pinned ?? home;
  const currentName = current ? channelNameWithPhone(current) : t('auto');

  async function choose(next: string | null) {
    if (next === pin || saving) return;
    const previous = pin;
    setPin(next);
    setSaving(true);
    try {
      const result = await putConversationSendChannel(conversation.id, next);
      if (!result.ok) {
        setPin(previous);
        toast.error(result.error || t('failed'));
        return;
      }
      const target = next ? byId.get(next) : undefined;
      toast.success(
        target
          ? t('switchedTo', { name: channelNameWithPhone(target) })
          : t('switchedAuto')
      );
      onSwitched?.();
    } finally {
      setSaving(false);
    }
  }

  const sendingFrom = (
    <span className="flex min-w-0 flex-1 items-center gap-1.5 px-2.5">
      <Smartphone
        aria-hidden="true"
        className="text-primary h-4 w-4 shrink-0"
      />
      <span className="text-wa-text-secondary shrink-0">{t('label')}</span>
      <bdi className="text-wa-text min-w-0 truncate font-semibold">
        {currentName}
      </bdi>
      {!pinned && home && (
        <span className="bg-primary-soft text-primary hidden shrink-0 rounded-full px-2 py-0.5 text-[11px] leading-4 font-medium @lg/thread:inline">
          {t('auto')}
        </span>
      )}
    </span>
  );

  // A viewer reads which number the chat is on and cannot change it.
  if (accountRole === 'viewer') {
    return (
      <div
        className={cn(BAR, 'border-wa-divider')}
        title={`${t('label')} ${currentName}`}
      >
        {sendingFrom}
      </div>
    );
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        title={`${currentName}. ${t(pinned ? 'pinnedTitle' : 'autoTitle')}`}
        // Holds the control's own words, which is what someone steering
        // by voice says.
        aria-label={`${t('label')} ${currentName}. ${t('change')}`}
        aria-busy={saving || undefined}
        className={cn(
          BAR,
          'group/sender border-primary/50 hover:border-primary focus-visible:ring-ring cursor-pointer transition-colors outline-none focus-visible:ring-2'
        )}
      >
        {sendingFrom}
        <span className="bg-primary text-primary-foreground group-hover/sender:bg-primary-hover flex shrink-0 items-center gap-1.5 self-stretch px-3 font-semibold transition-colors">
          {saving ? (
            <Loader2
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 animate-spin"
            />
          ) : (
            <ArrowRightLeft
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0"
            />
          )}
          <span className="@md/thread:hidden">{t('changeShort')}</span>
          <span className="hidden @md/thread:inline">{t('change')}</span>
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="border-border bg-popover w-[23rem] max-w-[calc(100vw-1rem)] p-1.5"
      >
        <SenderMenu
          options={options}
          pin={pin}
          pinned={pinned}
          home={home}
          onChoose={(next) => void choose(next)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const BAR =
  'bg-wa-panel flex h-8 w-full min-w-0 items-center overflow-hidden rounded-lg border text-start text-xs @3xl/thread:w-auto @3xl/thread:max-w-[60%] @3xl/thread:shrink-0';

/** What "Change number" opens: Automatic, then the numbers to pick from. */
export function SenderMenu({
  options,
  pin,
  pinned,
  home,
  onChoose,
}: {
  /** The numbers this person may send from. */
  options: readonly AccountNumber[];
  /** The number a person chose for this chat; null is automatic. */
  pin: string | null;
  pinned: AccountNumber | undefined;
  /** The number the customer last wrote to. */
  home: AccountNumber | undefined;
  onChoose: (next: string | null) => void;
}) {
  const t = useTranslations('Inbox.channelSwitch');
  const id = useId();
  const currentId = (pinned ?? home)?.id;
  const alone = !options.some((n) => n.id !== currentId);
  return (
    <>
      <div className="px-2 pt-1.5 pb-2">
        <p className="text-foreground text-sm font-semibold">{t('heading')}</p>
        <p id={`${id}hint`} className="text-muted-foreground mt-0.5 text-xs">
          {t('headingHint')}
        </p>
      </div>
      <DropdownMenuRadioGroup
        aria-label={t('heading')}
        // The arrow keys skip plain text in a menu, so it is read out
        // with the group.
        aria-describedby={cn(`${id}hint`, alone && `${id}none`)}
        value={pin ?? AUTOMATIC}
        onValueChange={(next: string) =>
          onChoose(next === AUTOMATIC ? null : next)
        }
      >
        <SenderOption
          value={AUTOMATIC}
          selected={!pin}
          icon={Reply}
          flipIcon
          name={t('auto')}
          hint={
            home
              ? t('autoHintWith', { name: channelNameWithPhone(home) })
              : t('autoHint')
          }
        />
        <DropdownMenuSeparator className="bg-border" />
        {options.map((n) => (
          <SenderOption
            key={n.id}
            value={n.id}
            selected={pin === n.id}
            icon={isLinkedDeviceNumber(n.provider) ? Smartphone : BadgeCheck}
            name={channelDisplayName(n)}
            phone={channelPhone(n)}
            down={isNumberDown(n)}
            hint={
              isLinkedDeviceNumber(n.provider) ? t('phoneHint') : t('metaHint')
            }
          />
        ))}
        {/* Pinned by someone else to a number this user may not use:
            show it, so the header never lies about where messages go. */}
        {pinned && !options.some((o) => o.id === pinned.id) && (
          <SenderOption
            value={pinned.id}
            selected
            disabled
            icon={
              isLinkedDeviceNumber(pinned.provider) ? Smartphone : BadgeCheck
            }
            name={channelDisplayName(pinned)}
            phone={channelPhone(pinned)}
            down={isNumberDown(pinned)}
            hint={t('notYours')}
          />
        )}
      </DropdownMenuRadioGroup>
      {alone && (
        <p id={`${id}none`} className="text-muted-foreground px-2 py-2 text-xs">
          {t('noNumbers')}
        </p>
      )}
    </>
  );
}

function SenderOption({
  value,
  selected,
  disabled,
  icon: Icon,
  flipIcon = false,
  name,
  phone,
  down = false,
  hint,
}: {
  value: string;
  selected: boolean;
  disabled?: boolean;
  icon: LucideIcon;
  /** An arrow points the other way in Arabic; a tick does not. */
  flipIcon?: boolean;
  name: string;
  phone?: string | null;
  down?: boolean;
  hint: string;
}) {
  const t = useTranslations('Inbox.channelSwitch');
  return (
    <DropdownMenuRadioItem
      value={value}
      disabled={disabled}
      closeOnClick
      className={cn(
        'my-0.5 cursor-pointer items-start gap-2.5 py-2 ps-2',
        selected && 'bg-primary-soft'
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
          selected
            ? 'bg-primary text-primary-foreground'
            : 'bg-muted text-muted-foreground'
        )}
      >
        <Icon className={cn('size-4', flipIcon && 'rtl:-scale-x-100')} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <bdi className="text-foreground min-w-0 font-medium break-words rtl:text-right">
            {name}
          </bdi>
          {down && (
            <span className="bg-destructive-soft text-destructive rounded-full px-2 text-[11px] leading-4 font-medium">
              {t('disconnected')}
            </span>
          )}
        </span>
        {phone && (
          <span
            dir="ltr"
            className="text-foreground block text-xs tabular-nums rtl:text-right"
          >
            {phone}
          </span>
        )}
        {/* What it can send says nothing while it cannot send; why it
            can't be picked always does. */}
        {(!down || disabled) && (
          <span className="text-muted-foreground block text-xs">{hint}</span>
        )}
      </span>
    </DropdownMenuRadioItem>
  );
}

/** A switch, as it reads in the thread. Centred like the date separators. */
export function ThreadChannelNote({
  event,
  actorName,
  isMe,
}: {
  event: ConversationEvent;
  actorName: string | null;
  isMe: boolean;
}) {
  const t = useTranslations('Inbox.channelSwitch');
  const who = isMe ? t('you') : actorName || t('someone');
  const time = threadTime(event.created_at);
  return (
    <div className="my-3 flex justify-center" role="note">
      <span className="bg-wa-date-chip text-wa-date-chip-fg inline-flex max-w-[90%] items-center gap-1.5 rounded-lg px-3 py-1 text-[11.5px] shadow-[0_1px_0.5px_rgba(11,20,26,0.13)]">
        <ArrowRightLeft className="h-3 w-3 shrink-0" />
        <span>
          {event.to_channel_id || event.to_label
            ? t('noteTo', { who, name: event.to_label ?? '' })
            : t('noteAuto', { who })}
          <span className="ms-1 opacity-70">· {time}</span>
        </span>
      </span>
    </div>
  );
}
