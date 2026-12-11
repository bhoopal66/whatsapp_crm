'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Upload, Trash2, CircleAlert } from 'lucide-react';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Card, CardContent } from '@/components/ui/card';
import { useTranslations } from 'next-intl';
import { SettingsPanelHead } from './settings-panel-head';
import { seedFullName } from '@/lib/settings/seed-name';
import { formatPhoneDisplay } from '@/lib/contacts/phone-format';
import { uiLocale } from '@/i18n/ui-locale';

const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const ALLOWED_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export function ProfileForm() {
  const t = useTranslations('Settings.profile');
  const { user, profile, refreshProfile } = useAuth();
  const supabase = createClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [fullName, setFullName] = useState('');
  const [pendingAvatar, setPendingAvatar] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [saving, setSaving] = useState(false);

  // Seed the name once the profile loads, and again only when the stored
  // name really changed and the field is untouched: `profile` is a new
  // object on any change (role, department), which must not wipe typing.
  const seededName = useRef<string | null>(null);
  useEffect(() => {
    if (!profile) return;
    const stored = profile.full_name ?? '';
    const seeded = seededName.current;
    seededName.current = stored;
    setFullName((current) => seedFullName(current, seeded, stored));
  }, [profile]);

  // The personal WhatsApp number a superadmin or admin recorded (414),
  // shown read-only: only they change it. RLS hands a person their own row
  // of the active workspace only. undefined = not loaded or unreadable
  // (the field stays hidden rather than claiming there is no number).
  const [whatsappNumber, setWhatsappNumber] = useState<
    string | null | undefined
  >(undefined);
  const userId = user?.id ?? null;
  const accountId = profile?.account_id ?? null;
  useEffect(() => {
    if (!userId || !accountId) return;
    let cancelled = false;
    void supabase
      .from('member_whatsapp_numbers')
      .select('phone')
      .eq('user_id', userId)
      .eq('account_id', accountId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        setWhatsappNumber(
          error
            ? undefined
            : ((data as { phone: string } | null)?.phone ?? null)
        );
      });
    return () => {
      cancelled = true;
    };
  }, [supabase, userId, accountId]);

  // Cleanup object URLs to avoid leaks.
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const currentAvatar =
    previewUrl ?? (!removeAvatar ? (profile?.avatar_url ?? null) : null);

  const initial = (fullName || profile?.full_name || profile?.email || 'U')
    .charAt(0)
    .toUpperCase();

  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // reset so the same file can be re-picked
    if (!file) return;

    if (!ALLOWED_MIME.has(file.type)) {
      toast.error(t('unsupportedImage'), {
        description: t('unsupportedImageDesc'),
      });
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      toast.error(t('imageTooLarge'), {
        description: t('imageTooLargeDesc'),
      });
      return;
    }

    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPendingAvatar(file);
    setPreviewUrl(URL.createObjectURL(file));
    setRemoveAvatar(false);
  };

  const onRemoveAvatar = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPendingAvatar(null);
    setPreviewUrl(null);
    setRemoveAvatar(true);
  };

  const nameChanged =
    !!profile && fullName.trim() !== (profile.full_name ?? '').trim();
  const dirty =
    !!profile && (nameChanged || pendingAvatar !== null || removeAvatar);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !profile || !dirty) return;

    const trimmedName = fullName.trim();
    if (!trimmedName) {
      toast.error(t('nameRequired'));
      return;
    }
    setSaving(true);
    try {
      // Only what was changed here: the name on an old tab may not be
      // the one an administrator has saved since.
      const values: { full_name?: string; avatar_url?: string | null } = {};
      if (nameChanged) values.full_name = trimmedName;

      // Upload a newly-staged image, if any.
      if (pendingAvatar) {
        const ext = pendingAvatar.name.split('.').pop()?.toLowerCase() || 'png';
        const path = `${user.id}/avatar-${Date.now()}.${ext}`;
        const { error: uploadError } = await supabase.storage
          .from('avatars')
          .upload(path, pendingAvatar, {
            cacheControl: '3600',
            upsert: true,
            contentType: pendingAvatar.type,
          });
        if (uploadError) {
          throw new Error(t('uploadFailed', { message: uploadError.message }));
        }
        const {
          data: { publicUrl },
        } = supabase.storage.from('avatars').getPublicUrl(path);
        values.avatar_url = publicUrl;
      } else if (removeAvatar) {
        values.avatar_url = null;
      }

      // Every workspace's row of this
      // person is updated on purpose: the name is theirs, not a workspace's.
      const { error: updateError } = await supabase
        .from('profiles')
        .update(values)
        .eq('user_id', user.id);
      if (updateError) {
        throw new Error(t('saveFailed', { message: updateError.message }));
      }

      setPendingAvatar(null);
      setPreviewUrl(null);
      setRemoveAvatar(false);
      await refreshProfile();

      toast.success(t('profileSaved'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const joined = user?.created_at
    ? new Date(user.created_at).toLocaleDateString(uiLocale(), {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      })
    : '—';

  return (
    <section className="animate-in fade-in-50 max-w-2xl duration-200">
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <form onSubmit={onSubmit} className="space-y-4">
        <Card>
          <CardContent className="space-y-6">
            {/* Avatar row */}
            <div className="flex flex-wrap items-center gap-5">
              <Avatar size="lg" className="size-16">
                {currentAvatar ? (
                  <AvatarImage src={currentAvatar} alt={fullName || 'Avatar'} />
                ) : null}
                <AvatarFallback className="bg-primary/10 text-primary text-base">
                  {initial}
                </AvatarFallback>
              </Avatar>

              <div className="flex flex-wrap gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="hidden"
                  onChange={onPickFile}
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={saving}
                >
                  <Upload className="size-4" />
                  {currentAvatar ? t('changePhoto') : t('uploadPhoto')}
                </Button>
                {currentAvatar && (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={onRemoveAvatar}
                    disabled={saving}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <Trash2 className="size-4" />
                    {t('remove')}
                  </Button>
                )}
                <p className="text-muted-foreground w-full text-xs">
                  {t('photoHint')}
                </p>
              </div>
            </div>

            {/* Name */}
            <div className="space-y-2">
              <Label htmlFor="profile-full-name" className="text-foreground">
                {t('displayName')}
              </Label>
              <Input
                id="profile-full-name"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Ada Lovelace"
                maxLength={120}
                disabled={saving}
                required
              />
            </div>

            {/* Email: read-only. A change here moved the login but not
              profiles.email; an administrator's change moves both (167). */}
            <div className="space-y-2">
              <Label htmlFor="profile-email" className="text-foreground">
                {t('email')}
              </Label>
              <Input
                id="profile-email"
                type="email"
                dir="ltr"
                value={profile?.email ?? ''}
                readOnly
                aria-describedby="profile-email-hint"
                className="bg-muted text-muted-foreground"
              />
              <p
                id="profile-email-hint"
                className="text-muted-foreground text-xs"
              >
                {t('emailReadOnly')}
              </p>
            </div>

            {/* Personal WhatsApp number: read-only, like the email; a
              superadmin or admin sets it in Settings → Members (414). */}
            {whatsappNumber !== undefined && (
              <div className="space-y-2">
                <Label htmlFor="profile-whatsapp" className="text-foreground">
                  {t('whatsappNumber.label')}
                </Label>
                <Input
                  id="profile-whatsapp"
                  type="tel"
                  dir="ltr"
                  value={
                    whatsappNumber
                      ? formatPhoneDisplay(`+${whatsappNumber}`)
                      : ''
                  }
                  readOnly
                  aria-describedby="profile-whatsapp-hint"
                  className="bg-muted text-muted-foreground"
                />
                <p
                  id="profile-whatsapp-hint"
                  className="text-muted-foreground text-xs"
                >
                  {whatsappNumber
                    ? t('whatsappNumber.changeHint')
                    : t('whatsappNumber.notSet')}
                </p>
              </div>
            )}

            {/* Read-only block */}
            <div className="border-border bg-muted rounded-lg border p-4">
              <p className="text-muted-foreground mb-3 text-xs font-semibold tracking-wider uppercase">
                {t('accountDetails')}
              </p>
              <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-muted-foreground">{t('role')}</dt>
                  <dd className="text-foreground mt-0.5 font-mono">
                    {profile?.role ?? 'user'}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('joined')}</dt>
                  <dd className="text-foreground mt-0.5">{joined}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">{t('userId')}</dt>
                  <dd className="text-muted-foreground mt-0.5 font-mono text-xs break-all">
                    {user?.id ?? '—'}
                  </dd>
                </div>
              </dl>
            </div>

            {!profile && (
              <p className="text-muted-foreground flex items-center gap-2 text-sm">
                <CircleAlert className="size-4" />
                {t('loading')}
              </p>
            )}
          </CardContent>
        </Card>

        <div className="flex justify-end">
          <Button type="submit" disabled={saving || !dirty || !profile}>
            {saving ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t('saving')}
              </>
            ) : (
              t('saveChanges')
            )}
          </Button>
        </div>
      </form>
    </section>
  );
}
