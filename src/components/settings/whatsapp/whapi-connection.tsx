'use client';

import { useState } from 'react';
import {
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  TriangleAlert,
} from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  MirrorNotSavedError,
  saveMirrorInboundMedia,
} from '@/lib/whatsapp/mirror-media-setting';
import type { NumberCheck, NumberRow } from '@/lib/whatsapp/number-overview';

import { WHAPI_PANEL } from './parts';
import { invalidateNumberCaches } from './use-number-hub';

/**
 * A Whapi number's own settings: the token, where its messages are
 * delivered, and whether customers' files are kept.
 *
 * One Save does all of it. The server checks the token and points the
 * channel's messages here on every save, so "set up delivery again" is a
 * save, and a new secret address is a save with the box ticked.
 */
export function WhapiConnection({
  row,
  check,
  onSaved,
  onKeepsFiles,
}: {
  row: NumberRow;
  check: NumberCheck | undefined;
  onSaved: () => void;
  /** The file switch was saved, this way. */
  onKeepsFiles: (on: boolean) => void;
}) {
  const t = useTranslations('Settings.whatsapp');
  const tHub = useTranslations('Settings.waHub.connection');
  const tShow = useTranslations('Settings.whatsappMeta');

  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [channelId, setChannelId] = useState(row.phone_number_id);
  const [newSecret, setNewSecret] = useState(false);
  const [saving, setSaving] = useState(false);

  async function save() {
    if (saving) return;
    // The saved token is never shown again, and the server needs one to
    // check: without it there is nothing to send.
    if (!token.trim()) {
      toast.error(t('tokenRequired'));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: token.trim(),
          channel_id: channelId.trim() || null,
          rotate_secret: newSecret,
          config_id: row.id,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body?.error || t('saveFailed'));
        return;
      }
      if (body.registration_error) {
        // The token is good, and no customer message arrives yet: the one
        // thing the admin has to act on, so it stays longer.
        toast.error(t('savedNoWebhook', { error: body.registration_error }), {
          duration: 12000,
        });
      } else {
        toast.success(t('saved'));
      }
      setToken('');
      setNewSecret(false);
      invalidateNumberCaches();
      onSaved();
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const addresses = check?.deliveredTo ?? [];

  return (
    <div className="space-y-6">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="whapi-token">{t('channelToken')}</Label>
            <div className="flex gap-2">
              <Input
                id="whapi-token"
                type={showToken ? 'text' : 'password'}
                autoComplete="off"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={t('channelTokenPlaceholder')}
                className="font-mono"
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={tShow(showToken ? 'hideToken' : 'showToken')}
                onClick={() => setShowToken((v) => !v)}
                className="shrink-0"
              >
                {showToken ? (
                  <EyeOff className="size-4" />
                ) : (
                  <Eye className="size-4" />
                )}
              </Button>
            </div>
            <p className="text-muted-foreground text-xs">{tHub('tokenHint')}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="whapi-channel-id">{t('channelIdLabel')}</Label>
            <Input
              id="whapi-channel-id"
              value={channelId}
              onChange={(e) => setChannelId(e.target.value)}
              placeholder={t('channelIdPlaceholder')}
              className="font-mono"
            />
            <p className="text-muted-foreground text-xs">
              {t('channelIdHint')}
            </p>
          </div>
        </div>
        <label className="flex items-start gap-2.5">
          <Checkbox
            checked={newSecret}
            onCheckedChange={(next) => setNewSecret(next === true)}
            className="mt-0.5"
          />
          <span className="text-sm">
            <span className="text-foreground block">{tHub('newSecret')}</span>
            <span className="text-muted-foreground block text-xs">
              {tHub('newSecretHint')}
            </span>
          </span>
        </label>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button type="submit" disabled={saving}>
            {saving ? <Loader2 className="size-4 animate-spin" /> : null}
            {saving ? t('saving') : t('saveConfig')}
          </Button>
          <a
            href={WHAPI_PANEL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary inline-flex items-center gap-1.5 text-sm hover:underline"
          >
            {tHub('openPanel')}
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        </div>
      </form>

      <Delivery row={row} addresses={addresses} />
      <MediaCopies row={row} onSaved={onKeepsFiles} />
    </div>
  );
}

/** Where the number's messages go. Another app's address reads them too. */
function Delivery({
  row,
  addresses,
}: {
  row: NumberRow;
  addresses: NonNullable<NumberCheck['deliveredTo']>;
}) {
  const t = useTranslations('Settings.whatsapp');
  const tHub = useTranslations('Settings.waHub.connection');
  const tMenu = useTranslations('ContextMenu');

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('copied'));
    } catch {
      toast.error(tHub('copyFailed'));
    }
  }

  return (
    <section aria-labelledby="wa-delivery" className="space-y-2">
      <h4 id="wa-delivery" className="text-foreground text-sm font-medium">
        {tHub('delivery')}
      </h4>
      {row.registered_at ? null : (
        <p className="border-warning/30 bg-warning-soft text-warning rounded-md border px-3 py-2 text-xs">
          {row.last_registration_error ? (
            <>
              {t('lastAttemptFailed')}
              <q>{row.last_registration_error}</q>{' '}
            </>
          ) : null}
          {t('webhookNotRegisteredHint')} {t('webhookHttpsHint')}
        </p>
      )}
      {addresses.length > 0 ? (
        <ul className="space-y-2">
          {addresses.map((address) => (
            <li key={address.url} className="space-y-1">
              <p
                className={
                  address.ours
                    ? 'text-muted-foreground text-xs'
                    : 'text-warning flex items-center gap-1 text-xs font-medium'
                }
              >
                {address.ours ? null : (
                  <TriangleAlert aria-hidden className="size-3 shrink-0" />
                )}
                {address.ours ? t('webhookOurs') : t('webhookForeign')}
              </p>
              <div className="flex items-center gap-2">
                <code
                  dir="ltr"
                  className="bg-card-2 text-foreground min-w-0 flex-1 rounded-md px-2.5 py-1.5 text-xs break-all"
                >
                  {address.url}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label={tMenu('copy')}
                  onClick={() => void copy(address.url)}
                  className="shrink-0"
                >
                  <Copy className="size-4" />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground text-xs">{tHub('deliveryOpen')}</p>
      )}
      {addresses.some((address) => !address.ours) ? (
        <p className="text-warning text-xs">{t('webhookForeignHint')}</p>
      ) : null}
    </section>
  );
}

function MediaCopies({
  row,
  onSaved,
}: {
  row: NumberRow;
  onSaved: (on: boolean) => void;
}) {
  const t = useTranslations('Settings.whatsapp');
  // Undefined on a row from before the switch existed: on, as the webhook
  // reads it.
  const [on, setOn] = useState(row.mirror_inbound_media !== false);
  const [saving, setSaving] = useState(false);

  async function change(next: boolean) {
    if (saving) return;
    setOn(next);
    setSaving(true);
    try {
      await saveMirrorInboundMedia(row.id, next);
      onSaved(next);
    } catch (error) {
      setOn(!next);
      toast.error(
        error instanceof MirrorNotSavedError
          ? t('mirrorInboundSaveGone')
          : t('mirrorInboundSaveFailed')
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="flex items-start justify-between gap-4">
      <div className="space-y-1">
        <Label htmlFor="mirror-media" className="font-medium">
          {t('mirrorInbound')}
        </Label>
        <p className="text-muted-foreground max-w-[70ch] text-xs">
          {t('mirrorInboundDesc')}
        </p>
        {on ? null : (
          <p className="text-warning text-xs">{t('mirrorInboundOffWarning')}</p>
        )}
      </div>
      <Switch
        id="mirror-media"
        checked={on}
        disabled={saving}
        onCheckedChange={(next) => void change(next)}
      />
    </section>
  );
}
