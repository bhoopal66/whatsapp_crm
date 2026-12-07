'use client';

import { useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Sparkles } from 'lucide-react';

import {
  type ChatAttachment,
  type ChatMessage,
  type ChatPerson,
  type SharedCallCard,
  type SharedWaHistoryCard,
  type SharedCard,
} from '@/lib/chat';
import {
  avatarTint,
  boldSegments,
  formatClock,
  initialOf,
  roleLabelKey,
} from '@/lib/chat/view';
import { attachmentDisplay, hidesVoiceBody } from '@/lib/chat/voice';
import { removedByModerator } from '@/lib/chat/moderation';
import { cn } from '@/lib/utils';

import { ChatFileChip, ChatImageThumb, ChatVideo } from './attachment-views';
import { useChatWorkspaceContext } from './chat-context';
import { ImageLightbox } from './image-lightbox';
import {
  MessageActions,
  MessageEditor,
  useMessageEdits,
  type RowActionContext,
} from './message-actions';
import { PlayedBy } from './played-by';
import { ForwardedLine, forwardedText, QuoteBlock } from './quote-block';
import { useQuoteLookup } from './quotes';
import { RichText } from './rich-text';
import { SharedCallCardBox } from './shared-call-card';
import { SharedWaHistoryCardBox } from './shared-wa-history-card';
import { SharedConversationCard } from './shared-conversation-card';
import { ChatVoiceNote } from './voice-note';

export interface MessageRowProps {
  message: ChatMessage;
  grouped: boolean;
  card?: SharedCard;
  callCard?: SharedCallCard;
  waHistoryCard?: SharedWaHistoryCard;
  /** The hover toolbar's context; no toolbar without it. */
  actions?: RowActionContext;
  onToggleReaction: (messageId: string, emoji: string) => void;
  /** Set when this message's files could not be read: reads them again. */
  onRetryFiles?: () => void;
  /** Opens the thread panel (a later job). */
  onOpenThread?: (rootId: string) => void;
  /** Gives the row its anchor id (message-<id>); the main timeline only, so ids stay unique. */
  anchor?: boolean;
  /** The target of a jump, tinted for a moment. */
  highlighted?: boolean;
}

function AttachmentView({
  a,
  authorId,
  onOpenImage,
}: {
  a: ChatAttachment;
  authorId: string | null;
  onOpenImage: () => void;
}) {
  const display = attachmentDisplay(a);
  if (display === 'audio')
    return (
      <ChatVoiceNote
        attachment={a}
        messageId={a.messageId}
        authorId={authorId}
        file
      />
    );
  if (display === 'voice')
    return (
      <div className="flex max-w-full flex-col">
        <ChatVoiceNote
          attachment={a}
          messageId={a.messageId}
          authorId={authorId}
        />
        <PlayedBy messageId={a.messageId} authorId={authorId} />
      </div>
    );
  if (display === 'image') return <ChatImageThumb a={a} onOpen={onOpenImage} />;
  if (display === 'video') return <ChatVideo a={a} />;
  return <ChatFileChip a={a} />;
}

/** Under a message shown without its files: they could not be read. */
export function FilesNotRead({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations('Chat.timeline');
  return (
    <p className="text-destructive mt-1 text-xs">
      {t('fileFailed')}{' '}
      <button type="button" onClick={onRetry} className="font-bold underline">
        {t('fileRetry')}
      </button>
    </p>
  );
}

export function MessageRow({
  message,
  grouped,
  card,
  callCard,
  waHistoryCard,
  actions,
  onToggleReaction,
  onRetryFiles,
  onOpenThread,
  anchor = false,
  highlighted = false,
}: MessageRowProps) {
  const t = useTranslations('Chat');
  const tRole = useTranslations('Sidebar');
  const tQuote = useTranslations('Chat.quote');
  const format = useFormatter();
  const { peopleById, people, userId, unknownName } = useChatWorkspaceContext();
  const quotes = useQuoteLookup();
  const edits = useMessageEdits(message);
  const rowRef = useRef<HTMLDivElement>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  const m = edits.shown;
  // The viewer steps across this message's images.
  const images = m.attachments
    .filter((a) => attachmentDisplay(a) === 'image')
    .map((a) => ({
      id: a.id,
      storagePath: a.storagePath,
      name: a.name,
      authorId: m.authorId,
      createdAt: m.createdAt,
    }));
  const system = m.authorKind === 'system';
  const person: ChatPerson | undefined = m.authorId
    ? peopleById.get(m.authorId.toLowerCase())
    : undefined;
  const name = system
    ? t('timeline.system')
    : (person?.fullName ?? unknownName);
  const roleKey = roleLabelKey(person?.role);
  const time = formatClock(m.createdAt);

  let body: React.ReactNode;
  if (m.deletedAt)
    body = (
      <p className="text-muted-foreground text-sm italic">
        {removedByModerator(m) ? t('timeline.removed') : t('timeline.deleted')}
      </p>
    );
  else if (system)
    body = (
      <p className="text-sm whitespace-pre-wrap">
        {boldSegments(m.body).map((s, i) =>
          s.bold ? <strong key={i}>{s.text}</strong> : s.text
        )}
      </p>
    );
  else if (hidesVoiceBody(m)) body = null;
  else
    body = (
      <RichText
        body={m.body}
        people={people}
        unknownName={t('unknownPerson')}
        trailing={
          m.editedAt && (
            <span className="text-muted-foreground ms-1 text-xs">
              {t('timeline.edited')}
            </span>
          )
        }
      />
    );

  // A tombstone shows nothing of what it was: no quote, no origin.
  const live = !m.deletedAt && !m.erasedAt;
  const replyToId = live ? m.replyToId : null;
  const quoted = replyToId ? quotes.get(replyToId) : null;
  const jump = quotes.jump;
  const quote = replyToId && (
    <QuoteBlock
      target={quoted}
      people={people}
      unknownName={t('unknownPerson')}
      systemName={t('timeline.system')}
      label={(key, values) => tQuote(key, values)}
      onJump={quoted && jump ? () => jump(replyToId) : undefined}
    />
  );
  const forwarded = live && m.forwarded && (
    <ForwardedLine
      text={forwardedText(
        m.forwarded,
        people,
        format.dateTime(new Date(m.forwarded.createdAt.replace(' ', 'T')), {
          dateStyle: 'medium',
        }),
        (key, values) => tQuote(key, values)
      )}
    />
  );

  if (edits.editing && !m.deletedAt)
    body = (
      <MessageEditor
        message={m}
        broadcasts={actions?.broadcasts ?? false}
        onSave={edits.save}
        onCancel={() => edits.setEditing(false)}
      />
    );

  return (
    <div
      ref={rowRef}
      id={anchor ? `message-${m.id}` : undefined}
      data-message-id={m.id}
      className={cn(
        'group hover:bg-muted/40 relative flex gap-3 px-4 transition-colors',
        grouped ? 'py-0.5' : 'pt-3 pb-0.5',
        highlighted && 'bg-warning-soft hover:bg-warning-soft'
      )}
    >
      {actions && !edits.editing && (
        <MessageActions
          message={m}
          ctx={actions}
          onToggleReaction={onToggleReaction}
          onOpenThread={onOpenThread}
          onEdit={() => edits.setEditing(true)}
          onDelete={edits.remove}
          rowRef={rowRef}
          hasCard={!!card || !!callCard}
        />
      )}
      <div className="w-9 shrink-0">
        {!grouped &&
          (system ? (
            <div className="bg-muted text-muted-foreground flex size-9 items-center justify-center rounded-lg">
              <Sparkles className="size-4" aria-hidden />
            </div>
          ) : (
            <div
              className={cn(
                'flex size-9 items-center justify-center rounded-lg text-sm font-bold',
                avatarTint(m.authorId)
              )}
            >
              {initialOf(person?.fullName)}
            </div>
          ))}
      </div>
      <div className="min-w-0 flex-1">
        {!grouped && (
          <p className="text-sm">
            <span className="font-bold">{name}</span>
            {!system && roleKey && (
              <span className="text-muted-foreground"> · {tRole(roleKey)}</span>
            )}
            <span className="text-muted-foreground"> · {time}</span>
          </p>
        )}
        {forwarded}
        {quote}
        {body}
        {m.attachments.length > 0 && (
          <div
            className={cn(
              'flex flex-wrap gap-2',
              body === null ? 'mt-1' : 'mt-1.5'
            )}
          >
            {m.attachments.map((a) => (
              <AttachmentView
                key={a.id}
                a={a}
                authorId={m.authorId}
                onOpenImage={() =>
                  setViewing(images.findIndex((i) => i.id === a.id))
                }
              />
            ))}
          </div>
        )}
        {onRetryFiles && live && !system && (
          <FilesNotRead onRetry={onRetryFiles} />
        )}
        {images.length > 0 && (
          <ImageLightbox
            images={images}
            index={viewing}
            onIndex={setViewing}
            onClose={() => setViewing(null)}
          />
        )}
        {card && !m.deletedAt && <SharedConversationCard card={card} />}
        {callCard && !m.deletedAt && <SharedCallCardBox card={callCard} />}
        {waHistoryCard && !m.deletedAt && (
          <SharedWaHistoryCardBox card={waHistoryCard} />
        )}
        {m.reactions.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {m.reactions.map((r) => {
              const mine = !!userId && r.userIds.includes(userId);
              return (
                <button
                  key={r.emoji}
                  type="button"
                  aria-pressed={mine}
                  aria-label={t('timeline.react', { emoji: r.emoji })}
                  onClick={() => onToggleReaction(m.id, r.emoji)}
                  className={cn(
                    'flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs',
                    mine
                      ? 'border-primary/50 bg-primary-soft text-primary font-semibold'
                      : 'hover:bg-muted'
                  )}
                >
                  <span>{r.emoji}</span>
                  <span>{r.count}</span>
                </button>
              );
            })}
          </div>
        )}
        {m.thread && m.thread.replyCount > 0 && (
          <button
            type="button"
            onClick={() => onOpenThread?.(m.id)}
            className="mt-1 flex items-center gap-2 rounded-md py-0.5 text-xs"
          >
            <span className="flex -space-x-1">
              {m.thread.authorIds.slice(0, 3).map((id) => (
                <span
                  key={id}
                  className={cn(
                    'ring-background flex size-6 items-center justify-center rounded text-xs font-bold ring-2',
                    avatarTint(id)
                  )}
                >
                  {initialOf(peopleById.get(id.toLowerCase())?.fullName)}
                </span>
              ))}
            </span>
            <span className="text-primary font-bold">
              {t('timeline.replies', {
                count: m.thread.replyCount,
                time: m.thread.lastReplyAt
                  ? formatClock(m.thread.lastReplyAt)
                  : '',
              })}
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
