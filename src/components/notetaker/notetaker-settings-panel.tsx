'use client';

/**
 * Settings → Note taker (admin+): the workspace's own Vexa server, which
 * sends a note-taker bot into Google Meet meetings (migration 359). The
 * key is write-only: the panel shows whether one is saved, never the key.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { SettingsPanelHead } from '@/components/settings/settings-panel-head';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import type { NotetakerSettingsView } from '@/lib/notetaker/settings';

export function NotetakerSettingsPanel() {
  const t = useTranslations('Notetaker.settings');
  const id = useId();
  const [view, setView] = useState<NotetakerSettingsView | null>(null);
  const [failed, setFailed] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [vexaUrl, setVexaUrl] = useState('');
  const [botName, setBotName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const show = (v: NotetakerSettingsView) => {
    setView(v);
    setEnabled(v.enabled);
    setVexaUrl(v.vexaUrl ?? '');
    setBotName(v.botName);
    setApiKey('');
  };

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await fetch('/api/notetaker/settings', { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      show(
        ((await res.json()) as { settings: NotetakerSettingsView }).settings
      );
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/notetaker/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          vexaUrl: vexaUrl.trim() || null,
          botName: botName.trim(),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        settings?: NotetakerSettingsView;
        error?: string;
      } | null;
      if (!res.ok || !body?.settings) {
        toast.error(body?.error ?? t('saveFailed'));
        return;
      }
      show(body.settings);
      toast.success(t('saved'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const removeKey = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/notetaker/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: null }),
      });
      const body = (await res.json().catch(() => null)) as {
        settings?: NotetakerSettingsView;
      } | null;
      if (res.ok && body?.settings) {
        show(body.settings);
        toast.success(t('keyRemoved'));
      } else toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    try {
      const res = await fetch('/api/notetaker/settings/test', {
        method: 'POST',
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
      } | null;
      if (res.ok && body?.ok) toast.success(t('testOk'));
      else toast.error(body?.error ?? t('testFailed'));
    } catch {
      toast.error(t('testFailed'));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div>
      <SettingsPanelHead title={t('title')} description={t('subtitle')} />
      {failed ? (
        <Card>
          <CardContent className="flex flex-wrap items-center gap-3 text-sm">
            {t('loadFailed')}
            <Button variant="outline" size="sm" onClick={() => void load()}>
              {t('retry')}
            </Button>
          </CardContent>
        </Card>
      ) : !view ? (
        <p className="text-muted-foreground text-sm">{t('loading')}</p>
      ) : (
        <Card>
          <CardContent className="space-y-5 text-sm">
            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor={`${id}-on`}>{t('enabled')}</Label>
                <p className="text-muted-foreground text-xs">
                  {t('enabledHint')}
                </p>
              </div>
              <Switch
                id={`${id}-on`}
                checked={enabled}
                onCheckedChange={setEnabled}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${id}-url`}>{t('serverUrl')}</Label>
              <Input
                id={`${id}-url`}
                value={vexaUrl}
                onChange={(e) => setVexaUrl(e.target.value)}
                placeholder="https://vexa.example.com:18056"
                dir="ltr"
                inputMode="url"
              />
              <p className="text-muted-foreground text-xs">
                {t('serverUrlHint')}
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${id}-key`}>{t('apiKey')}</Label>
              <Input
                id={`${id}-key`}
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={view.hasKey ? t('keySavedPlaceholder') : 'vxa_…'}
                dir="ltr"
              />
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-muted-foreground text-xs">
                  {view.hasKey ? t('keySaved') : t('keyHint')}
                </p>
                {view.hasKey &&
                  !apiKey.trim() &&
                  vexaUrl.trim().replace(/\/+$/, '') !==
                    (view.vexaUrl ?? '') && (
                    <p className="text-warning text-xs">
                      {t('keyDropsOnNewAddress')}
                    </p>
                  )}
                {view.hasKey && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => void removeKey()}
                  >
                    {t('removeKey')}
                  </Button>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${id}-bot`}>{t('botName')}</Label>
              <Input
                id={`${id}-bot`}
                value={botName}
                maxLength={100}
                onChange={(e) => setBotName(e.target.value)}
              />
              <p className="text-muted-foreground text-xs">
                {t('botNameHint')}
              </p>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void save()} disabled={saving}>
                {saving ? t('saving') : t('save')}
              </Button>
              <Button
                variant="outline"
                onClick={() => void test()}
                disabled={testing || !view.vexaUrl || !view.hasKey}
              >
                {testing ? t('testing') : t('test')}
              </Button>
            </div>
            <p className="text-muted-foreground text-xs">{t('consentHint')}</p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
