'use client';

// Linking a number: the three ways, in the words of what they mean for the
// phone, and the short form for the Whapi one. The QR way and the official
// number have their own screens (OpenWAConnectDialog, MetaChannelConfig).

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BadgeCheck,
  ChevronRight,
  KeyRound,
  Loader2,
  QrCode,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { MAX_CHANNEL_LABEL_LEN } from '@/lib/whatsapp/channel-management';

import { Steps, WHAPI_PANEL } from './parts';
import { invalidateNumberCaches } from './use-number-hub';

export interface LinkWays {
  /** False when this server has no gateway of its own for QR codes. */
  canScan: boolean;
  /** An account holds one official number at most. */
  hasOfficial: boolean;
  onScan: () => void;
  onWhapi: () => void;
  onOfficial: () => void;
}

/** The three ways to link a number, as buttons. */
export function LinkOptions({
  canScan,
  hasOfficial,
  onScan,
  onWhapi,
  onOfficial,
}: LinkWays) {
  const t = useTranslations('Settings.waHub.link');
  return (
    <div className="grid gap-2 text-start">
      <Way
        icon={QrCode}
        title={t('scan.title')}
        body={canScan ? t('scan.body') : t('scan.off')}
        badge={canScan ? t('recommended') : undefined}
        disabled={!canScan}
        onClick={onScan}
      />
      <Way
        icon={KeyRound}
        title={t('whapi.title')}
        body={t('whapi.body')}
        onClick={onWhapi}
      />
      <Way
        icon={BadgeCheck}
        title={t('official.title')}
        body={hasOfficial ? t('official.taken') : t('official.body')}
        disabled={hasOfficial}
        onClick={onOfficial}
      />
    </div>
  );
}

function Way({
  icon: Icon,
  title,
  body,
  badge,
  disabled = false,
  onClick,
}: {
  icon: LucideIcon;
  title: string;
  body: string;
  badge?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="border-border bg-card enabled:hover:bg-card-2 enabled:hover:border-primary/40 focus-visible:border-ring focus-visible:ring-ring/50 flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-start transition-colors outline-none focus-visible:ring-3 disabled:cursor-not-allowed"
    >
      <span
        className={
          disabled
            ? 'bg-muted text-muted-foreground flex size-10 shrink-0 items-center justify-center rounded-full'
            : 'bg-primary-soft text-primary flex size-10 shrink-0 items-center justify-center rounded-full'
        }
      >
        <Icon aria-hidden className="size-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span
            className={
              disabled
                ? 'text-muted-foreground text-sm font-semibold'
                : 'text-foreground text-sm font-semibold'
            }
          >
            {title}
          </span>
          {badge ? (
            <span className="bg-success-soft text-success rounded-full px-2 py-0.5 text-xs font-medium">
              {badge}
            </span>
          ) : null}
        </span>
        <span className="text-muted-foreground mt-0.5 block text-sm">
          {body}
        </span>
      </span>
      {disabled ? null : (
        <ChevronRight
          aria-hidden
          className="text-muted-foreground size-4 shrink-0 rtl:rotate-180"
        />
      )}
    </button>
  );
}

const EMPTY = { name: '', token: '', channelId: '' };
type WhapiDraft = typeof EMPTY;

/** "Link a number": the ways first, then the form of the Whapi one. */
export function LinkNumberDialog({
  step,
  onStep,
  ways,
  onLinked,
}: {
  /** Null: shut. */
  step: 'ways' | 'whapi' | null;
  onStep: (step: 'ways' | 'whapi' | null) => void;
  ways: LinkWays;
  /**
   * The number was saved. Its id, to open its page; null when the dialog was
   * shut, or the page left, before the answer came.
   */
  onLinked: (id: string | null) => void;
}) {
  const t = useTranslations('Settings.waHub.link');
  const tNumbers = useTranslations('Settings.numbers');
  // Kept here, where shutting the dialog does not lose what was typed.
  const [draft, setDraft] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const waiting = useRef(false);
  useEffect(() => {
    waiting.current = step === 'whapi';
    return () => {
      waiting.current = false;
    };
  }, [step]);

  async function link() {
    if (!draft.token.trim() || saving) return;
    setSaving(true);
    try {
      const res = await fetch('/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          create: true,
          label: draft.name.trim() || undefined,
          token: draft.token.trim(),
          channel_id: draft.channelId.trim() || null,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body?.error || tNumbers('addFailed'));
        return;
      }
      if (body.registration_error) {
        // Saved and sending, but nothing a customer writes arrives until
        // this is put right: the one message the admin must act on.
        toast.error(
          tNumbers('addedNoWebhook', { error: body.registration_error }),
          { duration: 12000 }
        );
      } else {
        toast.success(tNumbers('added'));
      }
      setDraft(EMPTY);
      invalidateNumberCaches();
      const id = typeof body.config_id === 'string' ? body.config_id : null;
      const stayed = waiting.current;
      if (stayed) onStep(null);
      onLinked(stayed ? id : null);
    } catch {
      toast.error(tNumbers('addFailed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={step !== null} onOpenChange={(open) => !open && onStep(null)}>
      <DialogContent className="border-border bg-popover text-popover-foreground sm:max-w-lg">
        {step === 'whapi' ? (
          <WhapiForm
            draft={draft}
            onChange={(part) => setDraft((prev) => ({ ...prev, ...part }))}
            saving={saving}
            onSubmit={() => void link()}
            onBack={() => onStep('ways')}
          />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="text-popover-foreground">
                {t('title')}
              </DialogTitle>
              <DialogDescription className="text-muted-foreground">
                {ways.canScan ? t('body') : t('bodyNoScan')}
              </DialogDescription>
            </DialogHeader>
            <LinkOptions {...ways} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function WhapiForm({
  draft,
  onChange,
  saving,
  onSubmit,
  onBack,
}: {
  draft: WhapiDraft;
  onChange: (part: Partial<WhapiDraft>) => void;
  saving: boolean;
  onSubmit: () => void;
  onBack: () => void;
}) {
  const t = useTranslations('Settings.numbers');
  const tHub = useTranslations('Settings.waHub.link');

  const panel = (text: ReactNode) => (
    <a
      href={WHAPI_PANEL}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary hover:underline"
    >
      {text}
    </a>
  );

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <DialogHeader>
        <DialogTitle className="text-popover-foreground">
          {tHub('whapi.title')}
        </DialogTitle>
        <DialogDescription className="text-muted-foreground">
          {tHub('whapi.formBody')}
        </DialogDescription>
      </DialogHeader>
      <Steps
        steps={[
          tHub.rich('whapi.step1', { panel }),
          tHub('whapi.step2'),
          tHub('whapi.step3'),
        ]}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="new-number-name">{t('nameLabel')}</Label>
          <Input
            id="new-number-name"
            value={draft.name}
            onChange={(e) => onChange({ name: e.target.value })}
            maxLength={MAX_CHANNEL_LABEL_LEN}
            placeholder={t('namePlaceholder')}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="new-number-channel">{t('channelIdLabel')}</Label>
          <Input
            id="new-number-channel"
            value={draft.channelId}
            onChange={(e) => onChange({ channelId: e.target.value })}
            placeholder={t('channelIdPlaceholder')}
            className="font-mono"
          />
        </div>
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="new-number-token">{t('tokenLabel')}</Label>
          <Input
            id="new-number-token"
            type="password"
            autoComplete="off"
            value={draft.token}
            onChange={(e) => onChange({ token: e.target.value })}
            placeholder={t('tokenPlaceholder')}
            className="font-mono"
          />
        </div>
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          onClick={onBack}
          disabled={saving}
        >
          {tHub('back')}
        </Button>
        <Button type="submit" disabled={!draft.token.trim() || saving}>
          {saving ? <Loader2 className="size-4 animate-spin" /> : null}
          {saving ? t('connecting') : t('connect')}
        </Button>
      </DialogFooter>
    </form>
  );
}
