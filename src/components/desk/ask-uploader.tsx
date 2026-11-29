'use client';

/**
 * "Ask uploader": a short note that becomes a task for the person who
 * uploaded the item (`POST /api/tasks`, source manual, kind follow-up).
 * The task rings that person's bell through the tasks' own
 * `task_assigned` trigger; nothing is sent to a customer.
 */
import { useId, useState } from 'react';
import { MessageCircleQuestion } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { askUploaderTask } from '@/lib/desk/sorting';
import type { QueueItem } from '@/lib/desk/store';

export function AskUploader({ item }: { item: QueueItem }) {
  const t = useTranslations('DeskSorting');
  const id = useId();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  if (!open)
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setOpen(true)}
      >
        <MessageCircleQuestion aria-hidden className="size-4" />
        {t('ask.open')}
      </Button>
    );

  const send = async () => {
    const task = askUploaderTask(item, note, t('ask.titlePrefix'));
    setBusy(true);
    try {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: task.title,
          note: task.note,
          kind: 'follow_up',
          source: 'manual',
          assignedTo: item.uploadedBy,
        }),
      });
      if (!res.ok) {
        toast.error(t('ask.failed'));
        return;
      }
      toast.success(t('ask.sent'));
      setNote('');
      setOpen(false);
    } catch {
      toast.error(t('ask.failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-card-2 space-y-2 rounded-md p-3">
      <Label htmlFor={id}>{t('ask.label')}</Label>
      <Textarea
        id={id}
        rows={2}
        value={note}
        maxLength={1000}
        placeholder={t('ask.placeholder')}
        onChange={(e) => setNote(e.target.value)}
      />
      <p className="text-muted-foreground text-xs">{t('ask.hint')}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy || note.trim() === ''}
          onClick={() => void send()}
        >
          {busy ? t('ask.sending') : t('ask.send')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => setOpen(false)}
        >
          {t('cancel')}
        </Button>
      </div>
    </div>
  );
}
