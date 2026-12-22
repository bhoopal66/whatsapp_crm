'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Loader2, NotebookPen, Pencil, X } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import {
  MAX_CHANNEL_NOTE_LEN,
  tidyChannelNote,
} from '@/lib/whatsapp/channel-management';

/**
 * The admins' note on a number, such as which phone it is on: read and
 * changed in place (465).
 */
export function NumberNote({
  name,
  note,
  onSave,
  className,
}: {
  /** The number's name: every line on the page has a note. */
  name: string;
  note: string | null;
  /** False: not saved, and the person was told. */
  onSave: (note: string | null) => Promise<boolean>;
  className?: string;
}) {
  const t = useTranslations('Settings.waHub.note');
  // `from`: the note the form was opened on. The one on the page can be a
  // colleague's by now, and closing the form unchanged must not undo theirs.
  const [draft, setDraft] = useState<{
    from: string | null;
    text: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  // The form takes the focus away with it: back to the button it came from.
  const editing = draft !== null;
  const wasEditing = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (
      wasEditing.current &&
      !editing &&
      document.activeElement === document.body
    ) {
      button.current?.focus();
    }
    wasEditing.current = editing;
  }, [editing]);

  async function save({ from, text }: NonNullable<typeof draft>) {
    const next = tidyChannelNote(text);
    if (next !== from) {
      setSaving(true);
      const saved = await onSave(next);
      setSaving(false);
      if (!saved) return;
      toast.success(next ? t('saved') : t('removed'));
    }
    setDraft(null);
  }

  if (draft !== null) {
    return (
      <form
        className={cn('flex max-w-xl items-center gap-1.5', className)}
        onSubmit={(e) => {
          e.preventDefault();
          void save(draft);
        }}
      >
        <Input
          value={draft.text}
          onChange={(e) => setDraft({ ...draft, text: e.target.value })}
          maxLength={MAX_CHANNEL_NOTE_LEN}
          placeholder={t('placeholder')}
          aria-label={t('label', { name })}
          dir="auto"
          autoFocus
          onKeyDown={(e) => {
            if (e.key === 'Escape') setDraft(null);
          }}
        />
        <Button
          type="submit"
          size="icon"
          variant="ghost"
          disabled={saving}
          title={t('save')}
          aria-label={t('save')}
        >
          {saving ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Check className="size-4" />
          )}
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          disabled={saving}
          onClick={() => setDraft(null)}
          title={t('cancel')}
          aria-label={t('cancel')}
        >
          <X className="size-4" />
        </Button>
      </form>
    );
  }
  if (!note) {
    return (
      <Button
        ref={button}
        size="xs"
        variant="ghost"
        onClick={() => setDraft({ from: null, text: '' })}
        aria-label={t('addTo', { name })}
        className={cn('text-muted-foreground -ms-2', className)}
      >
        <NotebookPen aria-hidden className="size-3.5" />
        {t('add')}
      </Button>
    );
  }
  return (
    <div className={cn('flex min-w-0 items-start gap-1.5', className)}>
      <NotebookPen
        aria-hidden
        className="text-muted-foreground mt-0.5 size-3.5 shrink-0"
      />
      <p dir="auto" className="text-foreground min-w-0 text-sm break-words">
        {note}
      </p>
      <Button
        ref={button}
        size="icon-xs"
        variant="ghost"
        onClick={() => setDraft({ from: note, text: note })}
        title={t('edit', { name })}
        aria-label={t('edit', { name })}
        className="text-muted-foreground -my-0.5 shrink-0"
      >
        <Pencil className="size-3" />
      </Button>
    </div>
  );
}
