'use client';

import { useState, useEffect, useCallback, type Dispatch } from 'react';
import {
  Sparkles,
  Hand,
  Undo2,
  Loader2,
  Send,
  Pencil,
  Trash2,
  Copy,
  X,
  AlertTriangle,
  ShieldAlert,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/hooks/use-auth';
import { useFailureWords } from '@/hooks/use-failure-words';
import {
  aiBannerState,
  bannerSnapshot,
  setPerChat,
  withOverride,
  type BannerOverride,
} from '@/lib/ai/banner-state';
import {
  draftFailure,
  type DraftMemory,
  type DraftMemoryAction,
} from '@/lib/ai/pending-draft';
import { RequestError } from '@/lib/http/failure';
import type { Conversation } from '@/types';
import {
  fetchAiAccountStatus,
  type AiAccountStatus,
} from '@/lib/inbox/ai-account-status';
import { ImportantBadge } from './important-badge';

// Account AI status: cached per account, warmed by the Inbox on mount
// (lib/inbox/ai-account-status.ts).

/** The conversation fields the banner reads. */
export type AiBannerConversation = Pick<
  Conversation,
  | 'id'
  | 'assigned_agent_id'
  | 'ai_autoreply_disabled'
  | 'ai_handoff_summary'
  | 'ai_paused_reason'
  | 'ai_paused_at'
  | 'ai_pending_draft'
  | 'ai_pending_draft_at'
  | 'ai_pending_draft_source'
  | 'ai_last_outcome'
  | 'ai_last_outcome_detail'
  | 'ai_last_outcome_at'
  | 'ai_attention_at'
>;

/** What a successful action changed on the row, for the parent to patch. */
export type AiBannerPatch = Partial<Omit<AiBannerConversation, 'id'>>;

// The row as each route leaves it. The realtime UPDATE reconciles the
// exact values (the 077 trigger, for one, re-pauses after a sent draft).
function takeOverPatch(userId: string | null | undefined): AiBannerPatch {
  return {
    ai_autoreply_disabled: true,
    ai_paused_reason: 'take_over',
    ai_paused_at: new Date().toISOString(),
    // The route clears the needs-attention stamp (migration 078).
    ai_attention_at: null,
    ...(userId ? { assigned_agent_id: userId } : {}),
  };
}
// Resume releases any assignment and clears the pause, the hand-off
// note and a held draft (POST /api/ai/autoreply).
const RESUME_PATCH: AiBannerPatch = {
  ai_autoreply_disabled: false,
  assigned_agent_id: undefined,
  ai_paused_reason: null,
  ai_paused_at: null,
  ai_handoff_summary: null,
  ai_pending_draft: null,
  ai_pending_draft_at: null,
  // 432's trigger clears the source with the draft.
  ai_pending_draft_source: null,
  ai_attention_at: null,
};
// Acting on a held draft is acting on the chat: attention clears too.
const DRAFT_CLEARED: AiBannerPatch = {
  ai_pending_draft: null,
  ai_pending_draft_at: null,
  ai_pending_draft_source: null,
  ai_attention_at: null,
};
// Nobody knows whether it was sent: the route pins the chat again.
const draftUnconfirmed = (): AiBannerPatch => ({
  ...DRAFT_CLEARED,
  ai_attention_at: new Date().toISOString(),
});

type Action = 'toggle' | 'send' | 'sendEdited' | 'discard';

interface AiThreadBannerProps {
  conversation: AiBannerConversation;
  /** `created_at` of the newest loaded bot-generated message. */
  lastAiReplyAt: string | null;
  /** The newest loaded message is the customer's. */
  lastMessageFromCustomer: boolean;
  /** The acting agent — "Take over" assigns the thread to them. */
  currentUserId?: string | null;
  /** Called after a successful action so the parent can patch its local
   *  conversation state (the realtime UPDATE also arrives, but this keeps
   *  the banner instant). */
  onChange?: (patch: AiBannerPatch) => void;
  /**
   * Where the thread put it: `top` (under the header) while the chat
   * needs attention (migration 078), else `bottom`, above the composer.
   * Only the border side differs; the thread chooses the slot.
   */
  placement?: 'top' | 'bottom';
  /** Held by the thread, so it survives the move between the two slots. */
  memory: DraftMemory;
  remember: Dispatch<DraftMemoryAction>;
}

/**
 * Inbox banner that surfaces + controls the AI auto-reply bot per
 * conversation (AI agent v2, migration 077). `aiBannerState()` picks
 * what it shows:
 *   - a held draft, or one written for a waiting customer in a chat
 *     its owner has not answered (432) → the draft + [Send draft]
 *     [Edit] [Discard]
 *   - paused here → why (take over / agent reply / hand-off) + [Resume]
 *   - assigned → "AI is off while assigned" + [Resume AI]
 *   - active → "AI is replying" + [Take over], and a warning when its
 *     last dispatch left the customer unanswered
 * Renders nothing when the account has no auto-reply configured, bar a
 * stored draft while owner drafts are on (see `aiBannerState`).
 */
export function AiThreadBanner({
  conversation: server,
  lastAiReplyAt,
  lastMessageFromCustomer,
  currentUserId,
  onChange,
  placement = 'bottom',
  memory,
  remember,
}: AiThreadBannerProps) {
  const t = useTranslations('Inbox.aiBanner');
  const failureWords = useFailureWords();
  const { accountId, salesRestricted } = useAuth();
  const conversationId = server.id;
  const [status, setStatus] = useState<AiAccountStatus | null>(null);
  // Every piece of local state remembers the chat (and, where it
  // matters, the server snapshot) it belongs to, and is ignored once
  // that changes — derived on render instead of reset in an effect.
  // Both are kept per chat: an answer for A settles A's slot only.
  const [busyBy, setBusyBy] = useState<Readonly<Record<string, Action>>>({});
  const [overrideBy, setOverrideBy] = useState<
    Readonly<Record<string, BannerOverride<AiBannerPatch>>>
  >({});
  const setBusy = useCallback(
    (v: { conv: string; action: Action } | { conv: string; action: null }) =>
      setBusyBy((b) => setPerChat(b, v.conv, v.action)),
    []
  );
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  useEffect(() => {
    // GET /api/ai/config refuses a restricted department; status stays null.
    if (!accountId || salesRestricted) return;
    let alive = true;
    fetchAiAccountStatus(accountId).then((s) => alive && setStatus(s));
    return () => {
      alive = false;
    };
  }, [accountId, salesRestricted]);

  const snapshot = bannerSnapshot(server);
  const conversation = withOverride(
    conversationId,
    server,
    overrideBy[conversationId] ?? null
  );
  const busyAction = busyBy[conversationId] ?? null;
  // Which text the expand / edit state belongs to: a newer draft or
  // note starts collapsed and unedited.
  const textKey = `${conversationId}:${conversation.ai_pending_draft_at ?? ''}:${
    conversation.ai_pending_draft ?? conversation.ai_handoff_summary ?? ''
  }`;
  const editText = memory.editing[textKey] ?? null;
  const expanded = expandedKey === textKey;

  const applied = useCallback(
    (patch: AiBannerPatch) => {
      setOverrideBy((o) =>
        setPerChat(o, conversationId, {
          forConversation: conversationId,
          forSnapshot: snapshot,
          value: patch,
        })
      );
      onChange?.(patch);
    },
    [conversationId, snapshot, onChange]
  );

  const setPaused = useCallback(
    async (paused: boolean, replyNow = false) => {
      setBusy({ conv: conversationId, action: 'toggle' });
      try {
        const res = await fetch(
          `/api/ai/autoreply/${encodeURIComponent(conversationId)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // "Take over" also assigns the thread to the acting agent.
            body: JSON.stringify(
              paused
                ? { paused: true, assign_to_me: true }
                : { paused: false, reply_now: replyNow }
            ),
          }
        );
        const j = await res.json().catch(() => ({}));
        if (!res.ok) {
          toast.error(j?.error ?? t('updateError'));
          return;
        }
        applied(paused ? takeOverPatch(currentUserId) : RESUME_PATCH);
        toast.success(
          paused
            ? t('tookOver')
            : j?.replying
              ? t('resumedReplying')
              : t('resumed')
        );
      } catch {
        toast.error(t('networkError'));
      } finally {
        setBusy({ conv: conversationId, action: null });
      }
    },
    [conversationId, currentUserId, applied, setBusy, t]
  );

  const draftAt = conversation.ai_pending_draft_at ?? null;
  const serverDraft = conversation.ai_pending_draft ?? null;
  const actOnDraft = useCallback(
    async (action: 'send' | 'discard', text?: string) => {
      setBusy({
        conv: conversationId,
        action: action === 'discard' ? 'discard' : text ? 'sendEdited' : 'send',
      });
      // The text Send was pressed on, readable and copyable while nobody
      // knows whether it was sent.
      const keepText = () =>
        remember({
          type: 'unconfirmed',
          conv: conversationId,
          text: action === 'send' ? (text ?? serverDraft ?? '') : '',
        });
      try {
        const res = await fetch(
          `/api/ai/pending-draft/${encodeURIComponent(conversationId)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Which draft this is: the one on screen, not whichever is
            // stored by the time the click arrives.
            body: JSON.stringify({
              action,
              draft_at: draftAt,
              ...(text ? { text } : {}),
            }),
          }
        );
        const j = await res.json().catch(() => ({}));
        if (!res.ok) {
          const failure = draftFailure(res.status, j);
          switch (failure.kind) {
            case 'changed':
              applied(failure.draft);
              toast.info(t('draftReplaced'));
              return;
            case 'maybeSent':
              keepText();
              applied(draftUnconfirmed());
              toast.warning(t('draftMaybeSent'));
              return;
            case 'sentUnsaved':
              keepText();
              applied(draftUnconfirmed());
              toast.warning(t('draftSentUnsaved'));
              return;
            case 'gone':
              applied(DRAFT_CLEARED);
              toast.error(failure.error ?? t('draftError'));
              return;
            case 'failed':
              toast.error(failureWords(new RequestError(res.status, j)));
              return;
            default: {
              const never: never = failure;
              return never;
            }
          }
        }
        remember({ type: 'editDone', key: textKey });
        remember({ type: 'confirmed', conv: conversationId });
        applied(DRAFT_CLEARED);
        toast.success(action === 'send' ? t('draftSent') : t('draftDiscarded'));
      } catch {
        // The answer was lost, not necessarily the send.
        keepText();
        toast.error(t('networkError'));
      } finally {
        setBusy({ conv: conversationId, action: null });
      }
    },
    [
      conversationId,
      textKey,
      draftAt,
      serverDraft,
      applied,
      remember,
      setBusy,
      failureWords,
      t,
    ]
  );

  // Account has no auto-reply → nothing to show. (Still loading → nothing.)
  const state = aiBannerState({
    autoReplyOn: !!status?.autoReplyOn,
    autoResumeMinutes: status?.autoResumeMinutes ?? null,
    ownerDraftsOn: !!status?.ownerDraftsOn,
    conversation,
    lastAiReplyAt,
    lastMessageFromCustomer,
  });
  const disabled = busyAction !== null;
  const attention = state.kind !== 'hidden' && state.attention;
  const important = attention ? (
    <ImportantBadge label={t('important')} />
  ) : null;
  const takeOverButton = (
    <BannerButton
      onClick={() => setPaused(true)}
      busy={busyAction === 'toggle'}
      disabled={disabled}
      icon={Hand}
      primary={attention}
    >
      {t('takeOver')}
    </BannerButton>
  );

  const unconfirmedText = memory.unconfirmed[conversationId] ?? null;
  const banner = renderState();
  if (unconfirmedText === null || state.kind === 'hidden') return banner;
  return (
    <>
      {banner}
      <div className="border-wa-divider bg-wa-panel-header flex items-start gap-2 border-t px-3 py-2 text-xs sm:px-4">
        <div className="min-w-0 flex-1">
          <p className="text-wa-text-secondary">{t('unconfirmedLabel')}</p>
          <p className="text-wa-text max-h-32 overflow-y-auto break-words whitespace-pre-wrap">
            {unconfirmedText}
          </p>
        </div>
        <BannerButton
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(unconfirmedText);
              toast.success(t('copiedText'));
            } catch {
              toast.error(t('updateError'));
            }
          }}
          busy={false}
          disabled={false}
          icon={Copy}
        >
          {t('copyText')}
        </BannerButton>
        <button
          type="button"
          aria-label={t('cancelEdit')}
          onClick={() => remember({ type: 'confirmed', conv: conversationId })}
          className="text-wa-text-secondary flex-shrink-0 p-1"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    </>
  );

  function renderState() {
    switch (state.kind) {
      case 'hidden':
        return null;

      case 'draft':
        return (
          <Banner
            tone={attention ? 'attention' : 'primary'}
            placement={placement}
            stacked
          >
            <div className="flex items-center gap-1.5">
              {important}
              <ShieldAlert className="text-wa-teal h-3.5 w-3.5 flex-shrink-0" />
              <span className="text-wa-text font-medium">
                {state.source === 'owner_wait'
                  ? t('ownerDraftTitle')
                  : t('draftTitle')}
              </span>
            </div>
            {state.source === 'owner_wait' ? (
              <p className="text-wa-text-secondary text-start">
                {t('ownerDraftExplain')}
              </p>
            ) : (
              state.reason && (
                <ExpandableText
                  text={t('draftReason', { reason: state.reason })}
                  expanded={expanded}
                  onToggle={() => setExpandedKey(expanded ? null : textKey)}
                  moreLabel={t('showMore')}
                  lessLabel={t('showLess')}
                />
              )
            )}
            {editText === null ? (
              <blockquote className="border-wa-teal bg-wa-panel text-wa-text max-h-48 overflow-y-auto rounded-e border-s-2 px-2.5 py-1.5 break-words whitespace-pre-wrap">
                {state.draft}
              </blockquote>
            ) : (
              <textarea
                aria-label={t('editLabel')}
                value={editText}
                onChange={(e) =>
                  remember({
                    type: 'edit',
                    key: textKey,
                    text: e.target.value,
                  })
                }
                disabled={disabled}
                rows={4}
                autoFocus
                className="border-wa-divider bg-wa-panel text-wa-text focus-visible:border-wa-teal max-h-48 min-h-16 w-full resize-y rounded border px-2.5 py-1.5 text-xs outline-none disabled:opacity-60"
              />
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {editText === null ? (
                <>
                  <BannerButton
                    onClick={() => actOnDraft('discard')}
                    busy={busyAction === 'discard'}
                    disabled={disabled}
                    icon={Trash2}
                  >
                    {t('discardDraft')}
                  </BannerButton>
                  <BannerButton
                    onClick={() =>
                      remember({
                        type: 'edit',
                        key: textKey,
                        text: state.draft,
                      })
                    }
                    busy={false}
                    disabled={disabled}
                    icon={Pencil}
                  >
                    {t('editDraft')}
                  </BannerButton>
                  <BannerButton
                    onClick={() => actOnDraft('send')}
                    busy={busyAction === 'send'}
                    disabled={disabled}
                    icon={Send}
                  >
                    {t('sendDraft')}
                  </BannerButton>
                </>
              ) : (
                <>
                  <BannerButton
                    onClick={() => remember({ type: 'editDone', key: textKey })}
                    busy={false}
                    disabled={disabled}
                    icon={X}
                  >
                    {t('cancelEdit')}
                  </BannerButton>
                  <BannerButton
                    onClick={() => actOnDraft('send', editText.trim())}
                    busy={busyAction === 'sendEdited'}
                    disabled={disabled || !editText.trim()}
                    icon={Send}
                  >
                    {t('sendEdited')}
                  </BannerButton>
                </>
              )}
            </div>
          </Banner>
        );

      case 'paused':
        return (
          <Banner
            tone={attention ? 'attention' : 'muted'}
            placement={placement}
          >
            <div className="min-w-0 flex-1">
              <p className="text-wa-text flex items-center gap-1.5 font-medium">
                {important}
                {attention
                  ? t('attentionTitle')
                  : state.reason === 'agent_reply'
                    ? t('pausedAgentReply')
                    : state.reason === 'handoff'
                      ? t('pausedHandoff')
                      : t('pausedTakeOver')}
              </p>
              {state.autoResume && (
                <p className="text-wa-text-secondary">
                  {t(
                    state.autoResume.unit === 'hours'
                      ? 'resumesAfterHours'
                      : 'resumesAfterMinutes',
                    { count: state.autoResume.count }
                  )}
                </p>
              )}
              {state.summary && (
                <ExpandableText
                  text={state.summary}
                  expanded={expanded}
                  onToggle={() => setExpandedKey(expanded ? null : textKey)}
                  moreLabel={t('showMore')}
                  lessLabel={t('showLess')}
                />
              )}
            </div>
            {/* Needing attention, the person can claim the chat or hand
              it back to the AI. */}
            {attention && takeOverButton}
            <BannerButton
              onClick={() => setPaused(false, state.replyNow)}
              busy={busyAction === 'toggle'}
              disabled={disabled}
              icon={Undo2}
            >
              {state.replyNow ? t('resumeAndReply') : t('resume')}
            </BannerButton>
          </Banner>
        );

      case 'assigned':
        return (
          <Banner
            tone={attention ? 'attention' : 'muted'}
            placement={placement}
          >
            <p className="text-wa-text-secondary flex min-w-0 flex-1 items-center gap-1.5">
              {important}
              <span className="truncate">{t('assignedText')}</span>
            </p>
            {attention && takeOverButton}
            <BannerButton
              onClick={() => setPaused(false)}
              busy={busyAction === 'toggle'}
              disabled={disabled}
              icon={Undo2}
            >
              {t('resume')}
            </BannerButton>
          </Banner>
        );

      case 'active':
        return (
          <Banner
            tone={attention ? 'attention' : 'primary'}
            placement={placement}
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                {important}
                <Sparkles className="text-wa-teal h-3.5 w-3.5 flex-shrink-0" />
                <span className="text-wa-text truncate font-medium">
                  {t('activeText')}
                </span>
              </div>
              {state.warning && (
                <div
                  role="status"
                  className="text-wa-warning mt-1 flex gap-1.5"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
                  <div className="min-w-0">
                    <p>
                      {t('outcomeWarning', {
                        reason: t(`outcome.${state.warning.outcome}`),
                      })}
                    </p>
                    {state.warning.detail && (
                      <p className="text-wa-text-secondary break-words">
                        {t('outcomeDetail', { detail: state.warning.detail })}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
            {takeOverButton}
          </Banner>
        );
    }
  }
}

// A note longer than one line is truncated until expanded; expanded, it
// shows in full, line breaks included.
const LONG_TEXT = 90;

function ExpandableText({
  text,
  expanded,
  onToggle,
  moreLabel,
  lessLabel,
}: {
  text: string;
  expanded: boolean;
  onToggle: () => void;
  moreLabel: string;
  lessLabel: string;
}) {
  const long = text.length > LONG_TEXT || text.includes('\n');
  return (
    <div className="text-wa-text-secondary flex min-w-0 items-start gap-2">
      <p
        className={cn(
          'min-w-0 flex-1',
          expanded ? 'break-words whitespace-pre-wrap' : 'truncate'
        )}
        title={expanded ? undefined : text}
      >
        {text}
      </p>
      {long && (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className="text-wa-teal flex-shrink-0 font-medium hover:underline"
        >
          {expanded ? lessLabel : moreLabel}
        </button>
      )}
    </div>
  );
}

function Banner({
  tone,
  placement,
  stacked,
  children,
}: {
  /** `attention`: a red edge, the one red beside the Important label. */
  tone: 'primary' | 'muted' | 'attention';
  placement: 'top' | 'bottom';
  /** Column layout, for the held draft's text, block and buttons. */
  stacked?: boolean;
  children: React.ReactNode;
}) {
  return (
    // Solid, like the composer it sits on: a translucent bar let the
    // chat wallpaper's doodles show through the text.
    <div
      className={cn(
        'border-wa-divider bg-wa-panel-header flex gap-3 px-3 py-2 text-xs sm:px-4',
        placement === 'top' ? 'border-b' : 'border-t',
        stacked ? 'flex-col gap-2' : 'items-center',
        tone === 'primary' && 'shadow-[inset_3px_0_0_var(--wa-teal)]',
        tone === 'attention' && 'shadow-[inset_3px_0_0_var(--destructive)]'
      )}
    >
      {children}
    </div>
  );
}

function BannerButton({
  onClick,
  busy,
  disabled,
  icon: Icon,
  primary,
  children,
}: {
  onClick: () => void;
  busy: boolean;
  disabled: boolean;
  icon: typeof Hand;
  /** Solid green: Take over on a chat that needs a person. */
  primary?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'inline-flex flex-shrink-0 items-center gap-1 rounded-full border px-3 py-1 font-medium transition-colors disabled:opacity-60',
        primary
          ? 'bg-wa-green text-wa-green-fg border-transparent hover:opacity-90'
          : 'border-wa-divider bg-wa-panel text-wa-teal hover:bg-wa-row-hover'
      )}
    >
      {busy ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : (
        <Icon className="h-3 w-3" />
      )}
      {children}
    </button>
  );
}
