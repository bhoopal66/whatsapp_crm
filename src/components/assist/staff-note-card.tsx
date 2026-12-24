'use client';

// ============================================================
// A note the staff assistant prepared: whom it is for, its exact text,
// and Save, Edit or Don't save. Nothing is saved before the person
// presses Save, and what they see here is what is saved, whatever the
// answer above it says. The customer's name comes from the database.
// ============================================================

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Check, Loader2, NotebookPen, PencilLine } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { contactHref } from '@/lib/command/contact-search';
import { cleanNote, type PreparedNote } from '@/lib/staff-assist/client';
import { NOTE_MAX_CHARS } from '@/lib/staff-assist/note-card';
import { cn } from '@/lib/utils';

export function StaffNoteCard({
  note,
  onSave,
  onDraft,
  onDrop,
  onOpenCustomer,
}: {
  note: PreparedNote;
  onSave: () => void;
  /**
   * The text being changed, or undefined to go back to the prepared one.
   * The conversation keeps it: this card is gone while the window is
   * closed.
   */
  onDraft: (text: string | undefined) => void;
  onDrop: () => void;
  /** The person follows the link to the customer's page. */
  onOpenCustomer: () => void;
}) {
  const t = useTranslations('StaffAssistant.note');
  const { card, state, error, draft } = note;
  const waiting = state === 'open' || state === 'saving';
  const saving = state === 'saving';
  const editing = waiting && draft !== undefined;
  const { name, phoneEnding } = card.customer;

  return (
    <div
      className={cn(
        'border-border bg-card max-w-[90%] rounded-xl border p-3 text-sm',
        state === 'dropped' && 'opacity-60'
      )}
    >
      <div className="flex items-start gap-2">
        <NotebookPen
          className="text-primary mt-0.5 size-4 shrink-0"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <p className="font-medium break-words">
            {name ? t('title', { name }) : t('titleNoName')}
          </p>
          {phoneEnding && (
            <p className="text-muted-foreground text-xs">
              {t('phoneEnding', { digits: phoneEnding })}
            </p>
          )}
        </div>
      </div>

      {editing ? (
        <Textarea
          value={draft}
          onChange={(e) => onDraft(e.target.value)}
          maxLength={NOTE_MAX_CHARS}
          aria-label={t('editLabel')}
          disabled={saving}
          rows={3}
          dir="auto"
          className="mt-2"
          autoFocus
        />
      ) : (
        <p
          dir="auto"
          className="mt-2 text-start break-words whitespace-pre-wrap"
        >
          {/* A change that could not be saved stays readable. */}
          {state === 'lost' && draft !== undefined ? draft : card.note}
        </p>
      )}

      {card.masked && waiting && !editing && (
        <p className="bg-warning-soft text-warning mt-2 rounded-md px-2 py-1 text-xs">
          {t('masked')}
        </p>
      )}
      {error && (
        <p className="bg-destructive-soft text-destructive mt-2 rounded-md px-2 py-1 text-xs">
          {t(`errors.${error}`)}
        </p>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {waiting ? (
          <>
            <span className="text-muted-foreground me-auto text-xs">
              {t('notSaved')}
            </span>
            {editing ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => onDraft(undefined)}
              >
                {t('cancelEdit')}
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={onDrop}
                >
                  {t('drop')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={saving}
                  onClick={() => onDraft(card.note)}
                >
                  <PencilLine className="size-4" aria-hidden="true" />
                  {t('edit')}
                </Button>
              </>
            )}
            <Button
              type="button"
              size="sm"
              disabled={saving || (editing && cleanNote(draft) === null)}
              onClick={onSave}
            >
              {saving ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="size-4" aria-hidden="true" />
              )}
              {t('save')}
            </Button>
          </>
        ) : (
          <>
            {state === 'saved' && (
              <span className="text-success flex items-center gap-1 text-xs">
                <Check className="size-4 shrink-0" aria-hidden="true" />
                {t('saved')}
              </span>
            )}
            {state === 'dropped' && (
              <span className="text-muted-foreground text-xs">
                {t('dropped')}
              </span>
            )}
            {state !== 'dropped' && error !== 'notFound' && (
              <Link
                href={contactHref(card.contactId)}
                onClick={onOpenCustomer}
                className="text-primary ms-auto text-xs underline-offset-2 hover:underline"
              >
                {t('openCustomer')}
              </Link>
            )}
          </>
        )}
      </div>
    </div>
  );
}
