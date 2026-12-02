'use client';

// The text read from one customer document (migration 386), under its row
// in the Documents card: a status badge (icon and word), a "Read text"
// disclosure with the text, the details found and missing, how it was
// read, the enhanced copy beside the original, and the actions. Text read
// from an enhanced copy waits for an agent to check and confirm it;
// an unreadable document asks for a clearer copy. Owners and admins can
// read a document again. Every write goes through
// POST /api/contacts/[id]/documents/[docId]/reading, which the database
// decides.

import { useState, type ComponentType } from 'react';
import { useTranslations } from 'next-intl';
import {
  AlertCircle,
  AlertTriangle,
  BadgeCheck,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileQuestion,
  HelpCircle,
  ImageIcon,
  Loader2,
  MinusCircle,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';

import { EmptyState } from '@/components/dashboard/empty-state';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useCan } from '@/hooks/use-can';
import { isDocType } from '@/lib/doc-reading/fields';
import { browserMediaUrl } from '@/lib/media/own-object';
import {
  KNOWN_SKIP_REASONS,
  canConfirmStatus,
  canRetryStatus,
  readingBadge,
  shownText,
  type ReadingBadgeKey,
  type ReadingTone,
  type ReadingView,
} from '@/lib/doc-reading/view';
import { cn } from '@/lib/utils';

const TONE: Record<ReadingTone, string> = {
  muted: 'bg-muted text-muted-foreground',
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  destructive: 'bg-destructive-soft text-destructive',
  info: 'bg-info-soft text-info',
};

const ICON: Record<ReadingBadgeKey, ComponentType<{ className?: string }>> = {
  pending: Clock,
  reading: Loader2,
  read: CheckCircle2,
  needsCheck: AlertTriangle,
  confirmed: BadgeCheck,
  partly: AlertCircle,
  unreadable: XCircle,
  unjudged: HelpCircle,
  failed: XCircle,
  skipped: MinusCircle,
};

const FIELD_KEYS = [
  'id_number',
  'name',
  'nationality',
  'expiry_date',
  'passport_number',
  'surname',
  'given_names',
  'date_of_birth',
  'licence_number',
  'company_name',
  'account_or_iban',
  'period',
  'bank_name',
  'file_number',
] as const;
type FieldKey = (typeof FIELD_KEYS)[number];
const isFieldKey = (k: string): k is FieldKey =>
  (FIELD_KEYS as readonly string[]).includes(k);

const REASON_KEYS = [
  ...KNOWN_SKIP_REASONS,
  'no_jev',
  'jev_failed',
  'enhance_not_configured',
] as const;
type ReasonKey = (typeof REASON_KEYS)[number];
const isReasonKey = (k: string | null): k is ReasonKey =>
  k !== null && (REASON_KEYS as readonly string[]).includes(k);

const chip =
  'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium';

export function DocReadingPanel({
  contactId,
  documentId,
  reading,
  enabled,
  originalUrl,
  originalIsImage,
  onChanged,
}: {
  contactId: string;
  documentId: string;
  reading: ReadingView | null;
  /** The workspace's switch: "Read text" for an older document only while on. */
  enabled: boolean;
  /** The original's stored URL (a name, wrapped here), when it opens in the app. */
  originalUrl: string | null;
  originalIsImage: boolean;
  onChanged: () => void;
}) {
  const t = useTranslations('DocReading');
  const canConfirm = useCan('confirm-doc-readings');
  const canRetry = useCan('retry-customer-documents');
  const [open, setOpen] = useState(false);
  const [showEnhanced, setShowEnhanced] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (body: { action: 'confirm' | 'retry'; text?: string }) => {
    setBusy(true);
    try {
      const r = await fetch(
        `/api/contacts/${encodeURIComponent(contactId)}/documents/${encodeURIComponent(documentId)}/reading`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      );
      if (!r.ok) {
        toast.error(
          body.action === 'confirm' ? t('confirmFailed') : t('retryFailed')
        );
        return;
      }
      toast.success(body.action === 'confirm' ? t('confirmed') : t('queued'));
      setDraft(null);
      onChanged();
    } catch {
      toast.error(
        body.action === 'confirm' ? t('confirmFailed') : t('retryFailed')
      );
    } finally {
      setBusy(false);
    }
  };

  if (!reading) {
    if (!enabled || !canRetry) return null;
    return (
      <Button
        variant="outline"
        size="xs"
        disabled={busy}
        onClick={() => void act({ action: 'retry' })}
      >
        <FileQuestion aria-hidden />
        {t('readNow')}
      </Button>
    );
  }

  const badge = readingBadge(reading.status);
  const Icon = ICON[badge.key];
  const text = shownText(reading);
  const editable = canConfirm && canConfirmStatus(reading.status);
  const value = draft ?? text ?? '';
  const found = Object.entries(reading.fields).filter(([k]) => isFieldKey(k));
  const missing = reading.missingFields.filter(isFieldKey);
  const fieldLabel = (k: string) => (isFieldKey(k) ? t(`field.${k}`) : k);

  return (
    <div className="w-full space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={cn(chip, TONE[badge.tone])}>
          <Icon
            className={cn(
              'size-3',
              reading.status === 'reading' && 'animate-spin'
            )}
            aria-hidden
          />
          {t(`badge.${badge.key}`)}
        </span>
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t('hideText') : t('showText')}
          <ChevronDown
            className={cn('transition-transform', open && 'rotate-180')}
            aria-hidden
          />
        </Button>
        {canRetry && canRetryStatus(reading.status) && (
          <Button
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => void act({ action: 'retry' })}
          >
            {t('retry')}
          </Button>
        )}
      </div>

      {open && (
        <div className="border-border bg-card-2 space-y-3 rounded-md border p-2.5 text-sm">
          {reading.status === 'needs_check' && (
            <div
              role="status"
              className="bg-warning-soft text-warning flex items-start gap-2 rounded-md p-2 text-xs"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              <div className="space-y-0.5">
                <p className="font-semibold">{t('enhancedBanner')}</p>
                <p>{t('checkHint')}</p>
              </div>
            </div>
          )}
          {reading.status === 'unreadable' && (
            <div
              role="status"
              className="bg-destructive-soft text-destructive flex items-center gap-2 rounded-md p-2 text-xs font-semibold"
            >
              <XCircle className="size-4 shrink-0" aria-hidden />
              {t('askClearerCopy')}
            </div>
          )}
          {reading.status === 'partly' && (
            <p className="text-muted-foreground text-xs">{t('partlyHint')}</p>
          )}
          {/* One line: a known reason already says it was not checked. */}
          {reading.status === 'unjudged' && !isReasonKey(reading.reason) && (
            <p className="text-muted-foreground text-xs">{t('unjudgedHint')}</p>
          )}
          {isReasonKey(reading.reason) && reading.status !== 'read' ? (
            <p className="text-muted-foreground text-xs">
              {t(`reason.${reading.reason}`)}
            </p>
          ) : (
            reading.status === 'failed' && (
              <p className="text-muted-foreground text-xs">
                {t('notReadGeneric')}
              </p>
            )
          )}

          {(reading.docType || reading.engine) && (
            <p className="text-muted-foreground text-xs">
              {reading.docType && isDocType(reading.docType)
                ? t('docTypeLabel', { type: t(`docType.${reading.docType}`) })
                : null}
              {reading.docType && isDocType(reading.docType) && reading.engine
                ? ' · '
                : null}
              {reading.engine
                ? t('engineLabel', { engine: t(`engine.${reading.engine}`) })
                : null}
            </p>
          )}

          {found.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs font-medium">{t('found')}</p>
              <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
                {found.map(([k, v]) => (
                  <div key={k} className="contents">
                    <dt className="text-muted-foreground">{fieldLabel(k)}</dt>
                    <dd className="break-words" dir="auto">
                      {v}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {reading.docType &&
            (missing.length > 0 ? (
              <p className="text-warning text-xs">
                {t('missing', {
                  fields: missing.map((m) => t(`field.${m}`)).join(', '),
                })}
              </p>
            ) : (
              found.length > 0 && (
                <p className="text-muted-foreground text-xs">{t('allFound')}</p>
              )
            ))}

          {editable ? (
            <div className="space-y-1.5">
              <label
                htmlFor={`doc-reading-${reading.id}`}
                className="text-xs font-medium"
              >
                {t('textLabel')}
              </label>
              <Textarea
                id={`doc-reading-${reading.id}`}
                dir="auto"
                rows={6}
                value={value}
                maxLength={60_000}
                onChange={(e) => setDraft(e.target.value)}
                className="font-mono text-xs"
              />
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void act({
                    action: 'confirm',
                    text: draft === null ? undefined : draft,
                  })
                }
              >
                <BadgeCheck aria-hidden />
                {t('confirm')}
              </Button>
            </div>
          ) : text ? (
            <pre
              dir="auto"
              className="bg-card border-border max-h-64 overflow-auto rounded-md border p-2 font-mono text-xs break-words whitespace-pre-wrap"
            >
              {text}
            </pre>
          ) : (
            reading.status !== 'pending' &&
            reading.status !== 'reading' && (
              <EmptyState
                icon={FileQuestion}
                title={t('noText')}
                className="min-h-0 py-3"
              />
            )
          )}

          {reading.status === 'confirmed' && (
            <p className="text-muted-foreground text-xs">
              {reading.correctedText ? t('correctedNote') : t('confirmedNote')}
            </p>
          )}

          {reading.enhancedUrl && (
            <div className="space-y-2">
              <Button
                variant="outline"
                size="xs"
                aria-expanded={showEnhanced}
                onClick={() => setShowEnhanced((v) => !v)}
              >
                <ImageIcon aria-hidden />
                {showEnhanced ? t('hideEnhanced') : t('showEnhanced')}
              </Button>
              {showEnhanced && (
                <div className="grid gap-2 sm:grid-cols-2">
                  {originalIsImage && originalUrl && (
                    <figure className="space-y-1">
                      {/* eslint-disable-next-line @next/next/no-img-element -- a signed-in media route, not a static asset */}
                      <img
                        src={browserMediaUrl(originalUrl)}
                        alt={t('original')}
                        className="border-border bg-card w-full rounded-md border object-contain"
                        loading="lazy"
                      />
                      <figcaption className="text-muted-foreground text-xs">
                        {t('original')}
                      </figcaption>
                    </figure>
                  )}
                  <figure className="space-y-1">
                    {/* eslint-disable-next-line @next/next/no-img-element -- a signed-in media route with a pass */}
                    <img
                      src={browserMediaUrl(reading.enhancedUrl)}
                      alt={t('enhancedImage')}
                      className="border-border bg-card w-full rounded-md border object-contain"
                      loading="lazy"
                    />
                    <figcaption className="text-muted-foreground text-xs">
                      {t('enhancedImage')}
                    </figcaption>
                  </figure>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
