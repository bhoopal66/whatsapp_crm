'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { AI_AUTO_REPLY_LIVE_CACHE_PREFIX } from '@/hooks/use-ai-auto-reply-live';
import { invalidateCached } from '@/lib/client-cache';
import { canEditSettings } from '@/lib/auth/roles';
import { fetchAccountMembers, staffOnly } from '@/lib/account/members';
import {
  apiKeyPayload,
  applyAiSaveResult,
  applyKeyFieldEvent,
  buildAiSavePlan,
  embeddingsKeyPayload,
  embeddingsSwitchNeedsKey,
  emptyAiConfigForm,
  readAiConfigResponse,
  switchAiProvider,
  switchEmbeddingsProvider,
  type AiConfigFormValues,
  type AiSavedState,
  type KeyField,
  type KeyFieldEvent,
} from '@/lib/ai/config-form';
import {
  providerTakesKey,
  type AiProvider,
  type EmbeddingsProvider,
} from '@/lib/ai/types';
import type { AccountMember } from '@/types';

/** A connected number, as GET /api/whatsapp/routes lists it. */
export interface ReplyNumber {
  id: string;
  name: string;
  isPrimary: boolean;
}

/**
 * The AI-config form behind the AI Agents tabs: one state, loaded once
 * per account, so switching tabs keeps unsaved edits; one Save (the
 * page's save bar). Also owns the `ai_reply` route, which the Auto-reply
 * tab's "Reply on" edits together with `reply_on_all_numbers`; it is
 * written through PUT /api/whatsapp/routes, which leaves every other
 * surface alone.
 */
export function useAiConfigForm() {
  const { accountId, accountRole, profileLoading } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;
  const t = useTranslations('Settings.aiConfig');

  const [loading, setLoading] = useState(true);
  // The last load failed: the form does not hold what is stored, so
  // nothing may be shown as the config or saved from it.
  const [loadError, setLoadError] = useState(false);
  // The version the form was loaded from, for the save to compare.
  const [updatedAt, setUpdatedAt] = useState<string | null | undefined>();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingEmbeddings, setTestingEmbeddings] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [configured, setConfigured] = useState(false);
  const [hasStoredKey, setHasStoredKey] = useState(false);
  const [hasStoredEmbeddingsKey, setHasStoredEmbeddingsKey] = useState(false);
  const [loaded, setLoaded] = useState<AiConfigFormValues>(emptyAiConfigForm);
  const [values, setValues] = useState<AiConfigFormValues>(emptyAiConfigForm);
  const [members, setMembers] = useState<AccountMember[]>([]);
  // The `ai_reply` route: null = no explicit route (saved) / nothing
  // picked (shown); the picker then shows the default number.
  const [numbers, setNumbers] = useState<ReplyNumber[]>([]);
  const [loadedRoute, setLoadedRoute] = useState<string | null>(null);
  const [aiReplyRoute, setAiReplyRoute] = useState<string | null>(null);
  // The number the AI uses with no explicit route.
  const [defaultRouteId, setDefaultRouteId] = useState<string | null>(null);

  // Keyed on the account so an in-place account switch refetches.
  const loadedAccountIdRef = useRef<string | null>(null);

  const set = useCallback(
    <K extends keyof AiConfigFormValues>(
      field: K,
      value: AiConfigFormValues[K]
    ) => setValues((v) => ({ ...v, [field]: value })),
    []
  );

  // The masked key inputs' focus/input/blur and "Remove key".
  // A saved key belongs to its saved provider: under another provider
  // the field has no saved key to fall back to.
  const keyEvent = (field: KeyField, event: KeyFieldEvent) =>
    setValues((v) => {
      const hasStored =
        field === 'apiKey'
          ? hasStoredKey && v.provider === loaded.provider
          : hasStoredEmbeddingsKey &&
            v.embeddingsProvider === loaded.embeddingsProvider;
      return applyKeyFieldEvent(v, field, event, hasStored);
    });

  const fetchRoutes = useCallback(async () => {
    // Best-effort: without it "Only on" offers just the default number.
    try {
      const res = await fetch('/api/whatsapp/routes');
      if (!res.ok) return;
      const data = await res.json();
      const list: ReplyNumber[] = (data.channels ?? []).map(
        (c: {
          id: string;
          label: string | null;
          waba_id: string | null;
          phone_number_id: string;
          is_primary: boolean;
        }) => ({
          id: c.id,
          name: c.label || c.waba_id || c.phone_number_id,
          isPrimary: c.is_primary,
        })
      );
      const row: {
        config_id: string | null;
        effective_config_id: string | null;
      } | null =
        (data.routes ?? []).find(
          (r: { surface: string }) => r.surface === 'ai_reply'
        ) ?? null;
      setNumbers(list);
      setDefaultRouteId(
        row?.effective_config_id ??
          list.find((n) => n.isPrimary)?.id ??
          list[0]?.id ??
          null
      );
      setLoadedRoute(row?.config_id ?? null);
      setAiReplyRoute(row?.config_id ?? null);
    } catch {
      // No picker.
    }
  }, []);

  const fetchConfig = useCallback(async (forAccount: string) => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/config');
      const read = readAiConfigResponse(
        res.ok,
        await res.json().catch(() => null)
      );
      // Another account's load has started meanwhile.
      if (loadedAccountIdRef.current !== forAccount) return;
      if (!read) throw new Error(`ai config load failed (${res.status})`);
      setConfigured(read.configured);
      setHasStoredKey(read.hasKey);
      setHasStoredEmbeddingsKey(read.hasEmbeddingsKey);
      setLoaded(read.values);
      setValues(read.values);
      setUpdatedAt(read.updatedAt);
      setLoadError(false);
    } catch {
      if (loadedAccountIdRef.current !== forAccount) return;
      loadedAccountIdRef.current = null;
      setLoadError(true);
    }
    setLoading(false);
  }, []);

  const load = useCallback(
    (forAccount: string) => {
      loadedAccountIdRef.current = forAccount;
      void fetchConfig(forAccount);
      void fetchRoutes();
      void fetchAccountMembers().then((all) => setMembers(staffOnly(all)));
    },
    [fetchConfig, fetchRoutes]
  );

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    load(accountId);
  }, [accountId, load]);

  const retry = () => {
    if (accountId) load(accountId);
  };

  // Swap the model defaults when the provider changes, unless the user
  // typed a custom model, and ask for the new provider's key.
  const changeProvider = (next: AiProvider) =>
    setValues((v) =>
      switchAiProvider(v, next, hasStoredKey ? loaded.provider : null)
    );

  // The saved embeddings key belongs to the saved embeddings provider.
  const storedEmbeddingsProvider: EmbeddingsProvider | null =
    hasStoredEmbeddingsKey ? loaded.embeddingsProvider : null;
  const changeEmbeddingsProvider = (next: EmbeddingsProvider) =>
    setValues((v) =>
      switchEmbeddingsProvider(v, next, storedEmbeddingsProvider)
    );

  const saved: AiSavedState = {
    configured,
    values: loaded,
    route: loadedRoute,
  };
  const current = { values, route: aiReplyRoute };
  const { dirty } = buildAiSavePlan(saved, current, defaultRouteId);

  const commitSaved = (next: AiSavedState) => {
    setConfigured(next.configured);
    setLoaded(next.values);
    setLoadedRoute(next.route);
  };

  const test = async () => {
    setTesting(true);
    try {
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: values.provider,
          model: values.model.trim(),
          api_key: apiKeyPayload(values),
        }),
      });
      const data = await res.json();
      if (res.ok) toast.success(t('testSuccess'));
      else toast.error(data.error ?? t('testRejected'));
    } catch {
      toast.error(t('testNetworkError'));
    } finally {
      setTesting(false);
    }
  };

  const testEmbeddings = async () => {
    setTestingEmbeddings(true);
    try {
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'embeddings',
          embeddings_provider: values.embeddingsProvider,
          embeddings_api_key: embeddingsKeyPayload(values),
        }),
      });
      const data = await res.json();
      if (res.ok) toast.success(t('testSuccess'));
      else toast.error(data.error ?? t('testRejected'));
    } catch {
      toast.error(t('testNetworkError'));
    } finally {
      setTestingEmbeddings(false);
    }
  };

  const save = async () => {
    if (!accountId || loading || loadError) return;
    if (!values.model.trim()) {
      toast.error(t('missingModel'));
      return;
    }
    if (values.retrievalMinScore.trim() !== '') {
      const n = Number(values.retrievalMinScore);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        toast.error(t('invalidThreshold'));
        return;
      }
    }
    if (
      !configured &&
      providerTakesKey(values.provider) &&
      apiKeyPayload(values) === undefined
    ) {
      toast.error(t('missingApiKey'));
      return;
    }
    if (embeddingsSwitchNeedsKey(values, storedEmbeddingsProvider)) {
      toast.error(t('embeddingsKeyForProvider'));
      return;
    }
    const plan = buildAiSavePlan(saved, current, defaultRouteId);
    let next = saved;
    setSaving(true);
    try {
      if (plan.config) {
        const res = await fetch('/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...plan.config,
            expectedUpdatedAt: updatedAt,
          }),
        });
        const data = await res.json();
        if (data?.code === 'STALE') {
          toast.error(t('stale'));
          load(accountId);
          return;
        }
        if (!res.ok) {
          toast.error(data.error ?? t('saveFailed'));
          return;
        }
        setUpdatedAt(data?.updated_at ?? undefined);
        // Saved even if the route PUT below fails, so a retry only PUTs.
        next = applyAiSaveResult(next, current, plan, {
          configSaved: true,
          routeSaved: false,
        });
        commitSaved(next);
      }
      if (plan.aiReplyRoute !== null) {
        // Only the ai_reply surface: the PUT leaves absent ones alone.
        const res = await fetch('/api/whatsapp/routes', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ routes: { ai_reply: plan.aiReplyRoute } }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toast.error(data.error ?? t('saveFailed'));
          return;
        }
        next = applyAiSaveResult(next, current, plan, {
          configSaved: false,
          routeSaved: true,
        });
        commitSaved(next);
        setAiReplyRoute(next.route);
      }
      toast.success(t('saveSuccess'));
      // The bot's switch decides which list campaign chats are in.
      invalidateCached(AI_AUTO_REPLY_LIVE_CACHE_PREFIX);
      await fetchConfig(accountId);
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    setValues(loaded);
    setAiReplyRoute(loadedRoute);
  };

  const remove = async () => {
    setRemoving(true);
    try {
      const res = await fetch('/api/ai/config', { method: 'DELETE' });
      if (res.ok) {
        toast.success(t('removeSuccess'));
        invalidateCached(AI_AUTO_REPLY_LIVE_CACHE_PREFIX);
        const blank = emptyAiConfigForm(values.provider);
        setConfigured(false);
        setHasStoredKey(false);
        setHasStoredEmbeddingsKey(false);
        setLoaded(blank);
        setValues(blank);
        setUpdatedAt(null);
      } else {
        const data = await res.json();
        toast.error(data.error ?? t('removeFailed'));
      }
    } catch {
      toast.error(t('removeFailed'));
    } finally {
      setRemoving(false);
    }
  };

  return {
    accountId,
    canEdit,
    loading: loading || profileLoading,
    /** The config could not be read: show an error with `retry`. */
    loadError,
    retry,
    /** Re-read what the server holds (the Brain tab changed it). */
    reload: retry,
    saving,
    testing,
    removing,
    configured,
    hasStoredKey,
    hasStoredEmbeddingsKey,
    values,
    /** What the server holds (the Overview and tab dots read these). */
    savedValues: loaded,
    savedAiReplyRoute: loadedRoute,
    set,
    keyEvent,
    changeProvider,
    changeEmbeddingsProvider,
    testingEmbeddings,
    testEmbeddings,
    members,
    numbers,
    aiReplyRoute,
    setAiReplyRoute,
    /** The number the AI uses while no explicit route is saved. */
    defaultRouteId,
    dirty,
    test,
    save,
    discard,
    remove,
  };
}

export type AiConfigForm = ReturnType<typeof useAiConfigForm>;
