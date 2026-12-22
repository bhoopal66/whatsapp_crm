'use client';

// ============================================================
// The chat screen's top bar, in two rows on one grey background:
//
//   1. who the customer is (avatar, name, number), and what the team
//      does with the chat: who is on it, then the two view utilities
//      (refresh, contact panel).
//   2. the chat's tags (`ThreadTagBar`), which replaced the
//      Open/Pending/Closed control, and which of our numbers it sends
//      from (`ThreadChannelSwitcher`). In a narrow thread these are two
//      lines, the number first.
//
// Presentational: `MessageThread` loads the messages and members and
// hands down what to show. The tag row reads its own reference data.
// ============================================================

import {
  ArrowLeft,
  Check,
  ChevronDown,
  MoreVertical,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Share2,
  Smartphone,
  UserPlus,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState } from 'react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { assignChangeKind } from '@/lib/inbox/assign-confirm';
import type { ConversationHandler } from '@/lib/inbox/handler';
import { cn } from '@/lib/utils';
import type { Contact, Profile } from '@/types';
import type {
  ConversationListContact,
  ConversationListItem,
} from '@/lib/inbox/conversations';

import { AssignConfirmDialog } from './assign-confirm-dialog';
import { ThreadRecordChips } from './record-chips';
import { AssistantPanelButton } from './assistant-panel';
import { ContactAvatar } from './contact-avatar';
import { ShareToChatButton } from '@/components/chat/share-to-chat-dialog';
import { CallButton } from '@/components/pbx/call-button';
import { useAuth } from '@/hooks/use-auth';
import { useMemberLoads } from '@/hooks/use-member-loads';
import { formatMemberLoad, isAtLimit } from '@/lib/assignment/ui';
import { useChatTags } from '@/hooks/use-chat-tags';
import { isShareOnlyViewer } from '@/lib/coordinators/ui';
import { ChatReminderButton } from './chat-reminder-button';
import { CoordinatorShareButton } from './coordinator-share-button';
import { ServiceWindowCountdown } from './service-window';
import { ThreadChannelSwitcher } from './thread-channel-switcher';
import { MemberPresenceDot } from './thread-presence';
import { ThreadTagBar, type ChatTagRowPatch } from './thread-tag-bar';

/** Round icon button in the thread header, WhatsApp-style. */
const HEADER_ICON_BUTTON =
  'text-wa-icon hover:bg-wa-icon-hover inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors';

/** The small caption at the top of a header menu. */
const MENU_HEADING = 'text-muted-foreground px-2 py-1.5 text-xs';

export interface ThreadHeaderProps {
  /** The open chat; its list row is enough for everything here. */
  conversation: ConversationListItem;
  contact: ConversationListContact;
  /**
   * The whole contact, once the chat's full row has been read. The Call
   * button waits for it: its do-not-contact check reads columns the
   * list row does not carry, so it must not be offered before then.
   */
  fullContact: Contact | null;
  /** The contact's name, else their number. */
  displayName: string;
  /** Mobile back-to-list; rendered below lg only. */
  onBack?: () => void;
  /** After this user switched the sending number (reloads the notes). */
  onChannelSwitched: () => void;
  /** Who to name on the assignee pill, and why (see MessageThread). */
  handler: ConversationHandler | null;
  /** "Me", or their name; `handlerTitle` says the rest. */
  handlerPillName: string | null;
  handlerTitle: string;
  /** Who this person may hand the chat to. */
  assignableProfiles: Profile[];
  assignedAgentId: string | null;
  /** The current assignee's name, for the confirmation's wording. */
  assignedAgentName: string | null;
  currentUserId: string | null;
  /**
   * Called only after the person confirms the change, with the assignee
   * the question showed. `askAgain` is called when someone else assigned
   * the chat meanwhile (`assignedAgentId` then shows who); it answers
   * false while another question is open here.
   */
  onAssign: (
    agentId: string | null,
    expected: string | null,
    askAgain: () => boolean,
    customer: string
  ) => void;
  onChatTagsChange: (conversationId: string, patch: ChatTagRowPatch) => void;
  /** The refresh button renders only when this is provided. */
  onRefresh?: () => void;
  isRefreshing: boolean;
  contactPanelOpen?: boolean;
  /** Desktop contact-panel toggle; renders only when provided. */
  onToggleContactPanel?: () => void;
  /** The bank this chat was shared with the viewer under (migration 133). */
  sharedBank?: string | null;
  /**
   * Time left in Meta's 24-hour window when under 2 hours (Cloud API
   * chats only, see MessageThread); null shows nothing.
   */
  serviceWindowCountdown?: { hours: number; minutes: number } | null;
  /**
   * The Assistant panel's "Put in reply box" (migration 343): the draft
   * joins this chat's composer, never sent by itself. The panel renders
   * only when this is provided.
   */
  onUseAssistantDraft?: (conversationId: string, text: string) => void;
  /** Meta's 24-hour window is closed (the Assistant's restart then
   *  points to the templates instead of the reply box). */
  freeTextBlocked?: boolean;
  onOpenTemplates?: () => void;
}

export function ThreadHeader({
  conversation,
  contact,
  fullContact,
  displayName,
  onBack,
  onChannelSwitched,
  handler,
  handlerPillName,
  handlerTitle,
  assignableProfiles,
  assignedAgentId,
  assignedAgentName,
  currentUserId,
  onAssign,
  onChatTagsChange,
  onRefresh,
  isRefreshing,
  contactPanelOpen,
  onToggleContactPanel,
  sharedBank = null,
  serviceWindowCountdown = null,
  onUseAssistantDraft,
  freeTextBlocked = false,
  onOpenTemplates,
}: ThreadHeaderProps) {
  const t = useTranslations('Inbox.messageThread');
  const tShare = useTranslations('Coordinators.share');
  const tLoad = useTranslations('ChatAssignment.load');
  // Each person's open chats and limit (migration 236), asked when the
  // Assign menu opens.
  const [assignMenuOpen, setAssignMenuOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsId = useId();
  const actionsRef = useRef<HTMLDivElement>(null);
  const actionsToggleRef = useRef<HTMLButtonElement>(null);
  const closeActions = () => setActionsOpen(false);
  // The "Chat actions" strip is of the chat it was opened in.
  const [actionsFor, setActionsFor] = useState(conversation.id);
  if (actionsFor !== conversation.id) {
    setActionsFor(conversation.id);
    setActionsOpen(false);
  }
  useEffect(() => {
    if (!actionsOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const at = e.target as Element | null;
      if (
        !at ||
        actionsRef.current?.contains(at) ||
        actionsToggleRef.current?.contains(at) ||
        // A menu or dialog opened from the strip is drawn elsewhere in
        // the page: hiding its anchor mid-press would move it.
        at.closest('[role="menu"],[role="listbox"],[role="dialog"]')
      )
        return;
      setActionsOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (actionsRef.current?.contains(document.activeElement))
        actionsToggleRef.current?.focus();
      setActionsOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [actionsOpen]);
  const memberLoads = useMemberLoads(assignMenuOpen);
  const { accountRole } = useAuth();
  // The sub-tag's name, which may name the bank to share with.
  const { tree: chatTagTree } = useChatTags();
  const subTagName = conversation.chat_sub_tag_id
    ? (chatTagTree.byId.get(conversation.chat_sub_tag_id)?.name ?? null)
    : null;
  const shareOnly = isShareOnlyViewer(
    accountRole,
    currentUserId,
    conversation,
    !!sharedBank
  );

  // A personal chat (migration 191) stays on its owner's own number,
  // is never shared, and only its owner takes or releases it.
  const personalOwnerId = conversation.personal_owner_id ?? null;
  const isPersonalOwner =
    personalOwnerId !== null && personalOwnerId === currentUserId;
  const personalLabel = !personalOwnerId
    ? null
    : isPersonalOwner
      ? t('personalMine')
      : t('personalOf', {
          name:
            assignableProfiles
              .find((p) => p.user_id === personalOwnerId)
              ?.full_name?.trim() || t('unknownAgent'),
        });
  const pillProfiles = personalOwnerId
    ? assignableProfiles.filter((p) => p.user_id === currentUserId)
    : assignableProfiles;

  // Assigning is one click in the menu, which made it easy to hand a
  // chat to the wrong person by accident, so every change is asked
  // first. The question remembers which chat it was asked about: one
  // that lands after the agent opened another chat is dropped.
  const [pendingAssign, setPendingAssign] = useState<{
    conversationId: string;
    agentId: string | null;
    name: string | null;
    meanwhile: boolean;
  } | null>(null);
  const openQuestion = useRef(pendingAssign);
  useEffect(() => {
    openQuestion.current = pendingAssign;
  });
  const askAssign = (agentId: string | null, name: string | null) => {
    if (!assignChangeKind(assignedAgentId, agentId)) return;
    setPendingAssign({
      conversationId: conversation.id,
      agentId,
      name,
      meanwhile: false,
    });
  };
  const confirmAssign = () => {
    const pending = pendingAssign;
    setPendingAssign(null);
    if (!pending || pending.conversationId !== conversation.id) return;
    const askAgain = () => {
      if (openQuestion.current?.conversationId === pending.conversationId)
        return false;
      setPendingAssign({ ...pending, meanwhile: true });
      return true;
    };
    onAssign(pending.agentId, assignedAgentId, askAgain, displayName);
  };

  const identity = (
    <>
      <ContactAvatar contact={contact} name={displayName} size={40} />
      <div className="min-w-0">
        <h2 className="text-wa-text truncate text-[15px] leading-5 font-medium">
          <bdi>{displayName}</bdi>
        </h2>
        {/* The number, unless it is already the name. */}
        {contact.name && (
          <p className="text-wa-text-secondary truncate text-xs leading-4">
            <span dir="ltr">{contact.phone}</span>
          </p>
        )}
        {/* What the chat is about: its open cases and deals. */}
        <ThreadRecordChips contactId={contact.id} />
        {personalLabel && (
          <p className="text-info inline-flex items-center gap-1 text-xs leading-4 font-medium">
            <Smartphone className="h-3 w-3 shrink-0" />
            {personalLabel}
          </p>
        )}
        {sharedBank && (
          <p className="text-wa-teal inline-flex items-center gap-1 text-xs leading-4 font-medium">
            <Share2 className="h-3 w-3 shrink-0" />
            {tShare('sharedLabel', { bank: sharedBank })}
          </p>
        )}
      </div>
    </>
  );

  return (
    // WhatsApp's grey bar, solid so the wallpaper never shows through.
    <div className="bg-wa-panel-header border-wa-divider relative shrink-0 border-b">
      {/* Row 1: the customer on the left; the person on the chat, and
        past a hairline the two view utilities (refresh, contact panel)
        at the far right. */}
      <div className="flex min-h-[60px] items-center justify-between gap-2 px-2 py-2 sm:px-4">
        <div className="flex min-w-0 items-center gap-2 @3xl/thread:gap-3">
          {/* Back-to-list button — mobile only. Hidden on lg+ where the
            conversation list is always visible next to the thread. */}
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label={t('backToConversations')}
              className={cn(HEADER_ICON_BUTTON, 'lg:hidden')}
            >
              <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
            </button>
          )}
          {/* The customer. On lg+ it opens and closes the contact panel,
            the way WhatsApp opens contact info from the chat title.
            Below lg there is no panel to toggle (the page renders it
            lg+ only), so there it is plain text: a button that merely
            ignored the pointer still took focus, and Enter flipped
            state nobody could see. `hidden` takes the other copy out of
            the tab order and the accessibility tree. */}
          {onToggleContactPanel ? (
            <>
              <div className="flex min-w-0 items-center gap-2 lg:hidden @3xl/thread:gap-3">
                {identity}
              </div>
              <button
                type="button"
                onClick={onToggleContactPanel}
                title={t('contactInfo')}
                aria-pressed={contactPanelOpen}
                className="hover:bg-wa-icon-hover -mx-1 hidden min-w-0 items-center gap-2 rounded-lg px-1 py-0.5 text-start transition-colors lg:flex @3xl/thread:gap-3"
              >
                {identity}
              </button>
            </>
          ) : (
            <div className="flex min-w-0 items-center gap-2 @3xl/thread:gap-3">
              {identity}
            </div>
          )}
        </div>

        {/* Right-hand controls. Each folds down as the thread narrows
          (container queries on `@container/thread`), so the contact's
          name always keeps its room: labels go first, then the
          refresh button. */}
        <div className="flex shrink-0 items-center gap-1 @3xl/thread:gap-1.5">
          {serviceWindowCountdown && (
            <ServiceWindowCountdown
              hours={serviceWindowCountdown.hours}
              minutes={serviceWindowCountdown.minutes}
            />
          )}
          {/* Who is on this chat, and the way to hand it to someone —
            one pill. It names the person to ask about this customer
            (the assignee, else whoever is replying, else the owner),
            which an Assign control alone could only do once somebody
            had pressed it; and it is never captioned "Assign", which
            made the header read as "nobody has this chat" when
            somebody plainly did. Green once formally assigned. */}
          {(!personalOwnerId || isPersonalOwner) && (
            <DropdownMenu onOpenChange={setAssignMenuOpen}>
              <DropdownMenuTrigger
                title={handlerTitle}
                // Starts with the pill's own words, which is what
                // someone steering by voice says.
                aria-label={`${handler ? handlerPillName : t('unassigned')}. ${t('assign')}: ${handlerTitle}`}
                className={cn(
                  'inline-flex h-8 max-w-[6.5rem] items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors @md/thread:max-w-[8.5rem] @2xl/thread:max-w-[11rem]',
                  handler?.kind === 'assigned'
                    ? 'bg-wa-chip-active text-wa-teal border-transparent'
                    : 'border-wa-divider bg-wa-panel text-wa-text-secondary hover:bg-wa-row-hover'
                )}
              >
                {handler ? (
                  <MemberPresenceDot userId={handler.userId} />
                ) : (
                  <UserPlus className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="truncate">
                  {handler ? handlerPillName : t('unassigned')}
                </span>
                <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="border-border bg-popover w-64 max-w-[calc(100vw-2rem)]"
              >
                <div className={MENU_HEADING}>{t('assignTo')}</div>
                {pillProfiles.length === 0 ? (
                  <DropdownMenuItem
                    disabled
                    className="text-muted-foreground text-sm"
                  >
                    {t('noTeammates')}
                  </DropdownMenuItem>
                ) : (
                  pillProfiles.map((p) => {
                    const isSelected = p.user_id === assignedAgentId;
                    const load = memberLoads.get(p.user_id);
                    const loadLabel = formatMemberLoad(load);
                    const atLimit = isAtLimit(load);
                    const loadTitle = !load
                      ? null
                      : load.chatLimit === null
                        ? tLoad('open', { count: load.openCount })
                        : tLoad(atLimit ? 'full' : 'openOf', {
                            count: load.openCount,
                            limit: load.chatLimit,
                          });
                    return (
                      <DropdownMenuItem
                        key={p.id}
                        onClick={() =>
                          askAssign(
                            p.user_id,
                            (p.full_name?.trim() ||
                              p.email ||
                              t('unknownAgent')) +
                              (p.user_id === currentUserId ? t('me') : '')
                          )
                        }
                        className={cn(
                          'text-sm',
                          isSelected
                            ? 'text-primary'
                            : 'text-popover-foreground'
                        )}
                      >
                        <MemberPresenceDot
                          userId={p.user_id}
                          className="me-2"
                        />
                        <span className="min-w-0 flex-1 truncate">
                          {p.full_name}
                          {p.user_id === currentUserId ? t('me') : ''}
                        </span>
                        {loadLabel ? (
                          <span
                            title={loadTitle ?? undefined}
                            className={cn(
                              'ms-2 shrink-0 text-xs tabular-nums',
                              atLimit
                                ? 'text-destructive'
                                : 'text-muted-foreground'
                            )}
                          >
                            <span aria-hidden="true">· {loadLabel}</span>
                            <span className="sr-only">{loadTitle}</span>
                          </span>
                        ) : null}
                        {isSelected && <Check className="ms-2 h-3 w-3" />}
                      </DropdownMenuItem>
                    );
                  })
                )}
                {assignedAgentId && (
                  <>
                    <DropdownMenuSeparator className="bg-border" />
                    <DropdownMenuItem
                      onClick={() => askAssign(null, null)}
                      className="text-muted-foreground text-sm"
                    >
                      {t('unassign')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <AssignConfirmDialog
            open={
              pendingAssign !== null &&
              pendingAssign.conversationId === conversation.id
            }
            customer={displayName}
            currentId={assignedAgentId}
            currentName={assignedAgentName ?? t('unknownAgent')}
            nextId={pendingAssign?.agentId ?? null}
            nextName={pendingAssign?.name ?? ''}
            meanwhile={pendingAssign?.meanwhile ?? false}
            onCancel={() => setPendingAssign(null)}
            onConfirm={confirmAssign}
          />

          {/* On a phone the icon buttons share one labelled "Chat
            actions" menu, so the customer's name and the agent keep their
            room. The buttons stay mounted (their dialogs live inside
            them); the strip is only shown or hidden. */}
          <button
            ref={actionsToggleRef}
            type="button"
            onClick={() => setActionsOpen((v) => !v)}
            aria-expanded={actionsOpen}
            aria-controls={actionsId}
            aria-label={t('chatActions')}
            title={t('chatActions')}
            className={cn(
              HEADER_ICON_BUTTON,
              '@3xl/thread:hidden',
              actionsOpen && 'bg-wa-icon-hover'
            )}
          >
            <MoreVertical className="h-5 w-5" />
          </button>
          <div
            ref={actionsRef}
            id={actionsId}
            role="group"
            aria-label={t('chatActions')}
            className={cn(
              'items-center gap-1 @3xl/thread:static @3xl/thread:flex @3xl/thread:gap-1.5 @3xl/thread:border-0 @3xl/thread:bg-transparent @3xl/thread:p-0 @3xl/thread:shadow-none',
              actionsOpen
                ? 'bg-wa-panel-header border-wa-divider absolute end-2 top-full z-20 flex rounded-lg border p-1.5 shadow-md'
                : 'hidden',
              // Folded (a phone, or a laptop with the contact panel open):
              // a labelled list, not a row of bare icons. Each icon button
              // shows its own aria-label as text beside the icon.
              '@max-3xl/thread:[&_button[aria-label]:hover]:bg-wa-row-hover @max-3xl/thread:min-w-52 @max-3xl/thread:flex-col @max-3xl/thread:items-stretch @max-3xl/thread:[&_button[aria-label]]:h-9 @max-3xl/thread:[&_button[aria-label]]:w-full @max-3xl/thread:[&_button[aria-label]]:justify-start @max-3xl/thread:[&_button[aria-label]]:gap-2.5 @max-3xl/thread:[&_button[aria-label]]:rounded-md @max-3xl/thread:[&_button[aria-label]]:border-transparent @max-3xl/thread:[&_button[aria-label]]:bg-transparent @max-3xl/thread:[&_button[aria-label]]:px-2.5 @max-3xl/thread:[&_button[aria-label]]:text-sm @max-3xl/thread:[&_button[aria-label]]:after:content-[attr(aria-label)] @max-3xl/thread:[&_button[aria-label]_span]:hidden'
            )}
          >
            {fullContact && (
              <CallButton
                key={conversation.id}
                contact={fullContact}
                conversationId={conversation.id}
              />
            )}
            {/* These open a dialog, so choosing one closes the strip. Only
              hidden, never unmounted: the dialog lives in its button. */}
            <div className="contents" onClick={closeActions}>
              <ShareToChatButton conversationId={conversation.id} />
              {/* A follow-up task about this customer and chat. Not for a
              share-only coordinator: the task's links must be visible to
              the writer (can_link_task), and a share does not extend
              can_view_contact / can_view_conversation. */}
              {!shareOnly && (
                <ChatReminderButton
                  key={`remind-${conversation.id}`}
                  conversationId={conversation.id}
                  contactId={contact.id}
                  customerName={displayName}
                  assignableProfiles={assignableProfiles}
                  currentUserId={currentUserId}
                />
              )}
              {/* The AI assistant (343): shows itself only while the
              workspace has it on, or to an owner/admin who can switch it
              on. Not for a share-only coordinator, like the task button.
              Never in a personal chat: its routes answer 409 personal_chat. */}
              {!shareOnly && onUseAssistantDraft && !personalOwnerId && (
                <AssistantPanelButton
                  key={`assist-${conversation.id}`}
                  conversationId={conversation.id}
                  onUseDraft={onUseAssistantDraft}
                  freeTextBlocked={freeTextBlocked}
                  onOpenTemplates={onOpenTemplates}
                />
              )}
              {!shareOnly && !personalOwnerId && (
                <CoordinatorShareButton
                  key={`coord-${conversation.id}`}
                  conversationId={conversation.id}
                  subTagName={subTagName}
                />
              )}
            </div>

            {onRefresh && (
              <span
                aria-hidden="true"
                className="bg-wa-divider mx-0.5 hidden h-6 w-px @3xl/thread:block"
              />
            )}

            {/* Manual refresh — forces a refetch of the messages + the
              conversation list (the parent bumps its resyncToken). Useful
              when realtime missed an event or the agent just wants to be
              sure nothing's stale. Only rendered when the parent wires
              up `onRefresh`, and folded away in a narrow thread, where
              the contact's name needs the room more (realtime and the
              reconnect resync still keep the thread current). */}
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                disabled={isRefreshing}
                aria-label={t('refreshConversation')}
                title={t('refresh')}
                className={cn(
                  HEADER_ICON_BUTTON,
                  'inline-flex disabled:opacity-60'
                )}
              >
                <RefreshCw
                  className={cn('h-4 w-4', isRefreshing && 'animate-spin')}
                />
              </button>
            )}
          </div>

          {/* Contact-panel toggle — desktop only. The contact sidebar
            eats a chunk of horizontal width that crowds the thread on
            smaller laptops; this lets agents reclaim it when they just
            want to read and reply. Hidden on mobile, where the sidebar
            never renders as a permanent panel anyway. Issue #258. */}
          {onToggleContactPanel && (
            <button
              type="button"
              onClick={onToggleContactPanel}
              aria-label={
                contactPanelOpen ? t('hideContactPanel') : t('showContactPanel')
              }
              title={contactPanelOpen ? t('hideContact') : t('showContact')}
              aria-pressed={contactPanelOpen}
              className={cn(
                HEADER_ICON_BUTTON,
                'hidden lg:inline-flex',
                contactPanelOpen && 'bg-wa-icon-hover'
              )}
            >
              {contactPanelOpen ? (
                <PanelRightClose className="h-4 w-4" />
              ) : (
                <PanelRightOpen className="h-4 w-4" />
              )}
            </button>
          )}
        </div>
      </div>

      {/* Row 2: which number this chat sends from (migration 061), and
        the chat's tags. Side by side in a wide thread; in a narrower one
        the number has a line of its own, on top, so it is never folded
        to an icon. Both are remounted per chat: an in-flight save (and
        its rollback or toast) must never land on the next chat opened.
        Either can be absent, and with neither there is no row. */}
      <div className="border-wa-divider flex min-h-10 flex-col justify-center gap-1.5 border-t px-2 py-1.5 empty:hidden sm:px-4 @3xl/thread:flex-row @3xl/thread:items-center @3xl/thread:justify-start @3xl/thread:gap-3">
        {!personalOwnerId && (
          <ThreadChannelSwitcher
            key={`number-${conversation.id}`}
            conversation={conversation}
            onSwitched={onChannelSwitched}
            locked={shareOnly}
          />
        )}
        <ThreadTagBar
          key={`tags-${conversation.id}`}
          conversation={conversation}
          onChatTagsChange={onChatTagsChange}
        />
      </div>
    </div>
  );
}
