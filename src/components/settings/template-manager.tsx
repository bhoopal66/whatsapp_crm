'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Plus,
  Trash2,
  Loader2,
  AlertCircle,
  X,
  Pencil,
  Upload,
  RefreshCw,
  Send,
} from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { uploadAccountMedia } from '@/lib/storage/upload-media';
import {
  headerMediaAccept,
  isMediaHeaderKind,
  toMb,
  validateHeaderMediaFile,
} from '@/lib/whatsapp/header-media';
import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { useTranslations } from 'next-intl';
import { Card, CardContent } from '@/components/ui/card';
import { SettingsPanelHead } from './settings-panel-head';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type {
  MessageTemplate,
  TemplateButton,
  TemplateSampleValues,
} from '@/types';
import { templateStatusConfig } from '@/lib/template-status';
import {
  templateSaveOutcome,
  type TemplateSaveOutcome,
} from '@/lib/whatsapp/template-save-outcome';
import {
  isLocalTemplate,
  templateRowPayload,
  templateSubmitBlock,
} from '@/lib/whatsapp/template-submit-row';
import { useAccountNumbers } from '@/hooks/use-whatsapp-numbers';
import {
  extractVariableIndices,
  TEMPLATE_LIMITS,
} from '@/lib/whatsapp/template-validators';
import { browserMediaUrl } from '@/lib/media/own-object';

const CATEGORIES = ['Marketing', 'Utility', 'Authentication'] as const;
type HeaderFormat = 'none' | 'text' | 'image' | 'video' | 'document';
const HEADER_FORMATS: HeaderFormat[] = [
  'none',
  'text',
  'image',
  'video',
  'document',
];

const categoryColors: Record<string, string> = {
  Marketing:
    'bg-violet-500/10 text-violet-700 border-violet-500/30 dark:text-violet-300',
  Utility: 'bg-info-soft text-info border-info/30',
  Authentication: 'bg-warning-soft text-warning border-warning/30',
};

interface TemplateFormData {
  name: string;
  category: MessageTemplate['category'];
  language: string;
  header_format: HeaderFormat;
  header_content: string;
  header_media_url: string;
  header_sample: string;
  body_text: string;
  body_samples: string[];
  footer_text: string;
  buttons: TemplateButton[];
}

const emptyForm: TemplateFormData = {
  name: '',
  category: 'Marketing',
  language: 'en_US',
  header_format: 'none',
  header_content: '',
  header_media_url: '',
  header_sample: '',
  body_text: '',
  body_samples: [],
  footer_text: '',
  buttons: [],
};

const COMMON_LANGUAGE_CODES = [
  'en_US',
  'en_GB',
  'en',
  'es',
  'es_ES',
  'es_MX',
  'fr',
  'fr_FR',
  'de',
  'it',
  'pt_BR',
  'pt_PT',
  'nl',
  'pl',
  'ru',
  'tr',
  'lt',
];

function emptyButton(type: TemplateButton['type']): TemplateButton {
  switch (type) {
    case 'QUICK_REPLY':
      return { type: 'QUICK_REPLY', text: '' };
    case 'URL':
      return { type: 'URL', text: '', url: '' };
    case 'PHONE_NUMBER':
      return { type: 'PHONE_NUMBER', text: '', phone_number: '' };
    case 'COPY_CODE':
      return { type: 'COPY_CODE', text: '', example: '' };
  }
}

export function TemplateManager() {
  const t = useTranslations('Settings.templates');
  const tForm = useTranslations('Flows.builder.form');
  const supabase = createClient();
  const { user, loading: authLoading } = useAuth();
  const numbers = useAccountNumbers();
  const hasMetaNumber = (numbers ?? []).some((n) => n.provider === 'meta');

  const [loading, setLoading] = useState(true);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [form, setForm] = useState<TemplateFormData>(emptyForm);
  // Non-null when the dialog is editing an existing row — switches the
  // submit handler from POST /submit to PATCH /[id] and changes the
  // dialog title + CTA. Set to the template id to pre-fill from a row.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // Template selected for the confirm-delete dialog. The destructive
  // action goes through this two-step against a slip on the trash icon.
  const [templateToDelete, setTemplateToDelete] =
    useState<MessageTemplate | null>(null);
  // The row whose "Submit to Meta" is being confirmed, and the one Meta is
  // being asked about.
  const [templateToSubmit, setTemplateToSubmit] =
    useState<MessageTemplate | null>(null);
  const [metaSubmittingId, setMetaSubmittingId] = useState<string | null>(null);
  // Header-media upload (issue #230 for images; video and document
  // joined later). Uploads to the account-scoped chat-media bucket and
  // stores the public URL in header_media_url — which is what every
  // send of the template then attaches, on both numbers.
  const [uploadingHeader, setUploadingHeader] = useState(false);
  const headerFileRef = useRef<HTMLInputElement>(null);

  // Body variable indices — `[1, 2, 3]` for "{{1}} {{2}} {{3}}". We
  // re-run the extractor on every render to keep the sample-value rows
  // in sync with what the user typed.
  const bodyVarCount = useMemo(
    () => extractVariableIndices(form.body_text).length,
    [form.body_text]
  );
  const headerVarCount = useMemo(
    () =>
      form.header_format === 'text'
        ? extractVariableIndices(form.header_content).length
        : 0,
    [form.header_format, form.header_content]
  );

  // Resize body_samples so it always has exactly bodyVarCount entries.
  // (We mutate via setForm in an effect so React owns the state.)
  useEffect(() => {
    setForm((prev) => {
      if (prev.body_samples.length === bodyVarCount) return prev;
      const next = prev.body_samples.slice(0, bodyVarCount);
      while (next.length < bodyVarCount) next.push('');
      return { ...prev, body_samples: next };
    });
  }, [bodyVarCount]);

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      setLoading(false);
      return;
    }
    fetchTemplates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user?.id]);

  async function fetchTemplates() {
    try {
      setLoading(true);
      // Account-scoped (RLS already limits rows to the account): a
      // template a teammate created, or one pulled in by Sync from
      // Meta, is still this account's template. Filtering on the
      // author hid those from everyone but the person who saved it.
      const { data, error } = await supabase
        .from('message_templates')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) throw error;
      setTemplates(data || []);
    } catch (err) {
      console.error('Failed to fetch templates:', err);
      toast.error(t('toastLoadFailed'));
    } finally {
      setLoading(false);
    }
  }

  function buildSubmitPayload() {
    const sample_values: TemplateSampleValues = {};
    if (form.body_samples.some((v) => v.trim())) {
      sample_values.body = form.body_samples.map((v) => v.trim());
    }
    if (form.header_format === 'text' && form.header_sample.trim()) {
      sample_values.header = [form.header_sample.trim()];
    }

    return {
      name: form.name.trim(),
      category: form.category,
      language: form.language.trim() || 'en_US',
      header_type:
        form.header_format === 'none' ? undefined : form.header_format,
      header_content:
        form.header_format === 'text' ? form.header_content.trim() : undefined,
      header_media_url:
        form.header_format !== 'none' && form.header_format !== 'text'
          ? form.header_media_url.trim() || undefined
          : undefined,
      body_text: form.body_text.trim(),
      footer_text: form.footer_text.trim() || undefined,
      buttons: form.buttons.length > 0 ? form.buttons : undefined,
      sample_values:
        Object.keys(sample_values).length > 0 ? sample_values : undefined,
    };
  }

  function openEdit(template: MessageTemplate) {
    setEditingId(template.id);
    setForm({
      name: template.name,
      category: template.category,
      language: template.language || 'en_US',
      header_format: (template.header_type ?? 'none') as HeaderFormat,
      header_content: template.header_content ?? '',
      header_media_url: template.header_media_url ?? '',
      header_sample: template.sample_values?.header?.[0] ?? '',
      body_text: template.body_text,
      body_samples: template.sample_values?.body ?? [],
      footer_text: template.footer_text ?? '',
      buttons: template.buttons ?? [],
    });
    setDialogOpen(true);
  }

  function openCreate() {
    setEditingId(null);
    setForm(emptyForm);
    setDialogOpen(true);
  }

  /**
   * Pull the WABA's template registry into the list. Templates built in
   * Meta Business Manager are approved and sendable but invisible here
   * until synced — see /api/whatsapp/templates/sync.
   */
  async function handleSync() {
    if (!user) return;
    setSyncing(true);
    try {
      const res = await fetch('/api/whatsapp/templates/sync', {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t('toastSyncFailed'));
      toast.success(
        t('toastSynced', {
          total: data.total,
          created: data.created,
          updated: data.updated,
        })
      );
      await fetchTemplates();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('toastSyncFailed'));
    } finally {
      setSyncing(false);
    }
  }

  function announce(
    outcome: TemplateSaveOutcome,
    refused: 'toastMetaRefused' | 'metaRefusedIt'
  ) {
    switch (outcome.kind) {
      case 'submitted':
        toast.success(t('toastSubmitNewSuccess'));
        break;
      case 'edited':
        toast.success(t('toastEditSaved'));
        break;
      case 'no_meta_number':
        toast.success(t('toastSavedLinkedOnly'));
        break;
      case 'meta_unavailable':
        toast.warning(t('toastSavedMetaUnavailable'));
        break;
      case 'refused':
        toast.error(t(refused, { reason: outcome.reason }), {
          duration: 15_000,
        });
        break;
      default:
        outcome satisfies never;
    }
  }

  async function handleSubmit() {
    // AUTHENTICATION is blocked by the persistent banner + disabled
    // submit button; this is a defensive second line of defense.
    if (form.category === 'Authentication') return;
    try {
      setSubmitting(true);
      const isEdit = editingId !== null;
      const url = isEdit
        ? `/api/whatsapp/templates/${encodeURIComponent(editingId)}`
        : '/api/whatsapp/templates/submit';
      const res = await fetch(url, {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSubmitPayload()),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data?.code === 'TEMPLATE_EXISTS') {
          throw new Error(t('toastTemplateExists'));
        }
        if (data?.code === 'META_HAS_IT') {
          throw new Error(t('toastMetaHasIt'));
        }
        if (data?.code === 'META_NO_ANSWER') {
          throw new Error(t('toastMetaNoAnswer'));
        }
        if (data?.code === 'META_ACCEPTED_NOT_SAVED') {
          // Part of it may be saved: the list shows what is.
          await fetchTemplates();
          throw new Error(t('toastMetaAcceptedNotSaved'));
        }
        throw new Error(
          data?.error ||
            `${isEdit ? 'Edit' : 'Submit'} failed (HTTP ${res.status})`
        );
      }
      // Refresh first, then close — re-opening the dialog
      // immediately should not show a stale list.
      if (user) await fetchTemplates();
      // Saved either way; what Meta did with it is in the answer.
      announce(templateSaveOutcome(data?.meta), 'toastMetaRefused');
      setDialogOpen(false);
      setForm(emptyForm);
      setEditingId(null);
    } catch (err) {
      console.error('Submit error:', err);
      toast.error(err instanceof Error ? err.message : t('toastSubmitFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  /** A saved row sent to Meta with the content it has. */
  async function confirmSubmitToMeta() {
    const target = templateToSubmit;
    if (!target || metaSubmittingId || templateSubmitBlock(target)) return;
    setMetaSubmittingId(target.id);
    try {
      const res = await fetch('/api/whatsapp/templates/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(templateRowPayload(target)),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        switch (data?.code) {
          case 'TEMPLATE_EXISTS':
          case 'META_HAS_IT':
            throw new Error(t('toastMetaHasIt'));
          case 'META_NO_ANSWER':
            throw new Error(t('toastMetaNoAnswer'));
          case 'TEMPLATE_GONE':
            throw new Error(t('toastTemplateGone'));
          case 'META_ACCEPTED_NOT_SAVED':
            throw new Error(t('toastMetaAcceptedNotSaved'));
          default:
            throw new Error(data?.error || t('toastSubmitFailed'));
        }
      }
      setTemplates((prev) =>
        prev.map((row) => (row.id === target.id ? data.template : row))
      );
      announce(templateSaveOutcome(data.meta), 'metaRefusedIt');
    } catch (err) {
      console.error('Submit to Meta error:', err);
      toast.error(err instanceof Error ? err.message : t('toastSubmitFailed'));
      // What is saved may not be what the list shows.
      await fetchTemplates();
    } finally {
      setMetaSubmittingId(null);
      setTemplateToSubmit(null);
    }
  }

  async function confirmDelete() {
    const target = templateToDelete;
    if (!target || deletingId) return;
    setDeletingId(target.id);
    try {
      // Removes the row here only. Meta's own delete takes every language
      // and blocks the name for 30 days, so nothing here calls it.
      const res = await fetch(
        `/api/whatsapp/templates/${encodeURIComponent(target.id)}`,
        {
          method: 'DELETE',
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Delete failed (HTTP ${res.status})`);
      }
      toast.success(t('toastDeleteSuccess'));
      setTemplates((prev) => prev.filter((t) => t.id !== target.id));
      setTemplateToDelete(null);
    } catch (err) {
      console.error('Delete error:', err);
      toast.error(err instanceof Error ? err.message : t('toastDeleteError'));
    } finally {
      setDeletingId(null);
    }
  }

  // The patch type unions every field across button variants. The
  // conditional rendering below ensures only fields valid for the
  // current button's `type` reach this function, so the runtime
  // assertion + per-type spread preserves discriminated-union
  // invariants without forcing every call site to thread the type
  // through generics (which TS can't infer from a partial literal).
  type ButtonPatch = {
    text?: string;
    url?: string;
    phone_number?: string;
    example?: string;
  };
  function updateButton(index: number, patch: ButtonPatch) {
    setForm((prev) => {
      const current = prev.buttons[index];
      if (!current) return prev;
      const next = [...prev.buttons];
      // Per-variant spread keeps the discriminant pinned. Switch
      // exhaustiveness is enforced by TypeScript.
      switch (current.type) {
        case 'QUICK_REPLY':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
          };
          break;
        case 'URL':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
            ...(patch.url !== undefined && { url: patch.url }),
            ...(patch.example !== undefined && { example: patch.example }),
          };
          break;
        case 'PHONE_NUMBER':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
            ...(patch.phone_number !== undefined && {
              phone_number: patch.phone_number,
            }),
          };
          break;
        case 'COPY_CODE':
          next[index] = {
            ...current,
            ...(patch.text !== undefined && { text: patch.text }),
            ...(patch.example !== undefined && { example: patch.example }),
          };
          break;
      }
      return { ...prev, buttons: next };
    });
  }

  function changeButtonType(index: number, type: TemplateButton['type']) {
    setForm((prev) => {
      const next = [...prev.buttons];
      next[index] = emptyButton(type);
      return { ...prev, buttons: next };
    });
  }

  function removeButton(index: number) {
    setForm((prev) => ({
      ...prev,
      buttons: prev.buttons.filter((_, i) => i !== index),
    }));
  }

  function addButton() {
    if (form.buttons.length >= TEMPLATE_LIMITS.maxButtonsTotal) return;
    setForm((prev) => ({
      ...prev,
      buttons: [...prev.buttons, emptyButton('QUICK_REPLY')],
    }));
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="text-primary size-6 animate-spin" />
      </div>
    );
  }

  const submitBlock = templateToSubmit && templateSubmitBlock(templateToSubmit);
  const headerNeedsMedia =
    form.header_format !== 'none' && form.header_format !== 'text';

  async function handleHeaderMediaFile(file: File) {
    if (!isMediaHeaderKind(form.header_format)) return;
    const problem = validateHeaderMediaFile(form.header_format, file);
    if (problem?.kind === 'type') {
      toast.error(
        t('toastInvalidMedia', {
          format: form.header_format,
          types: problem.allowed.join(', '),
        })
      );
      return;
    }
    if (problem?.kind === 'size') {
      toast.error(
        t('toastMediaTooLarge', {
          size: toMb(problem.bytes),
          max: toMb(problem.maxBytes),
        })
      );
      return;
    }
    setUploadingHeader(true);
    try {
      const { publicUrl } = await uploadAccountMedia('chat-media', file);
      setForm((f) => ({ ...f, header_media_url: publicUrl }));
      toast.success(t('toastUploadSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('toastUploadFailed'));
    } finally {
      setUploadingHeader(false);
    }
  }

  return (
    <section className="animate-in fade-in-50 space-y-4 duration-200">
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
        action={
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={handleSync} disabled={syncing}>
              {syncing ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <RefreshCw className="size-4" />
              )}
              {t('syncFromMeta')}
            </Button>
            <Button onClick={openCreate}>
              <Plus className="size-4" />
              {t('newTemplate')}
            </Button>
          </div>
        }
      />

      {templates.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12 text-center">
            <p className="text-muted-foreground text-sm">{t('noTemplates')}</p>
            <p className="text-muted-foreground mt-1 text-xs">
              {t('createFirst')}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3 xl:grid-cols-2">
          {templates.map((template) => {
            const statusKey = template.status || 'DRAFT';
            const status = templateStatusConfig[statusKey];
            return (
              <Card key={template.id}>
                <CardContent className="flex items-start justify-between pt-4">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-foreground font-medium">
                        {template.name}
                      </h3>
                      <Badge
                        className={`border text-xs ${categoryColors[template.category] || ''}`}
                      >
                        {template.category}
                      </Badge>
                      <Badge className={`border text-xs ${status.classes}`}>
                        {status.label}
                      </Badge>
                      {/* A refused one says why below instead: Sync would
                          not bring it. */}
                      {hasMetaNumber &&
                        !template.meta_template_id &&
                        !template.submission_error &&
                        !template.rejection_reason && (
                          <Badge className="bg-warning-soft text-warning border-warning/30 border text-xs">
                            {t('notLinkedToMeta')}
                          </Badge>
                        )}
                      {template.language && (
                        <span className="text-muted-foreground text-xs uppercase">
                          {template.language}
                        </span>
                      )}
                      {template.quality_score && (
                        <span
                          className={`text-xs font-medium uppercase ${
                            template.quality_score === 'GREEN'
                              ? 'text-success'
                              : template.quality_score === 'YELLOW'
                                ? 'text-warning'
                                : 'text-destructive'
                          }`}
                          title={t('qualityScoreTitle')}
                        >
                          {template.quality_score}
                        </span>
                      )}
                    </div>
                    <p className="text-muted-foreground line-clamp-2 text-sm">
                      {template.body_text}
                    </p>
                    {template.footer_text && (
                      <p className="text-muted-foreground text-xs italic">
                        {template.footer_text}
                      </p>
                    )}
                    {(template.rejection_reason ||
                      template.submission_error) && (
                      <div className="border-destructive/30 bg-destructive-soft text-destructive flex items-start gap-1.5 rounded border px-2 py-1.5 text-xs">
                        <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                        <span>
                          {/* Its badge may say Approved (for linked
                              numbers), so the row says who refused. */}
                          {template.submission_error &&
                          !template.meta_template_id
                            ? t('metaRefusedIt', {
                                reason: template.submission_error,
                              })
                            : template.rejection_reason ||
                              template.submission_error}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="ms-2 flex shrink-0 items-center gap-1">
                    {hasMetaNumber && isLocalTemplate(template) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setTemplateToSubmit(template)}
                        disabled={metaSubmittingId !== null}
                        className="text-muted-foreground hover:text-primary hover:bg-primary/10 h-8 px-2"
                      >
                        {metaSubmittingId === template.id ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Send className="size-3.5 rtl:-scale-x-100" />
                        )}
                        <span>{t('submitToMeta')}</span>
                      </Button>
                    )}
                    {/* A template synced from Meta is edited there; the
                        route refuses it (409). The reason sits on the
                        wrapper: a disabled button shows no title. */}
                    {template.meta_template_id && (
                      <span title={t('editInMeta')}>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled
                          aria-label={t('editInMeta')}
                          className="text-muted-foreground h-8 px-2"
                        >
                          <Pencil className="size-3.5" />
                          {t('edit')}
                        </Button>
                      </span>
                    )}
                    {!template.meta_template_id &&
                      (statusKey === 'APPROVED' ||
                        statusKey === 'REJECTED' ||
                        statusKey === 'PAUSED') && (
                        <Button
                          variant="ghost"
                          size="sm"
                          // Meta is being asked about the text as it is.
                          disabled={metaSubmittingId === template.id}
                          onClick={() => openEdit(template)}
                          title={t('editTitle')}
                          aria-label={t('editLabel')}
                          className="text-muted-foreground hover:text-primary hover:bg-primary/10 h-8 px-2"
                        >
                          <Pencil className="size-3.5" />
                          {t('edit')}
                        </Button>
                      )}
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setTemplateToDelete(template)}
                      disabled={deletingId === template.id}
                      aria-label={t('deleteLocallyAria')}
                      title={t('deleteLocallyTitle')}
                      className="text-muted-foreground hover:bg-destructive-soft hover:text-destructive h-8 w-8"
                    >
                      {deletingId === template.id ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Trash2 className="size-4" />
                      )}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            setEditingId(null);
            setForm(emptyForm);
          }
        }}
      >
        <DialogContent className="bg-popover border-border max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">
              {editingId ? t('dialogEditTitle') : t('dialogNewTitle')}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {editingId ? t('dialogEditDesc') : t('dialogNewDesc')}
            </DialogDescription>
          </DialogHeader>

          {form.category === 'Authentication' && (
            <div className="border-warning/30 bg-warning-soft text-warning flex items-start gap-2 rounded border px-3 py-2 text-xs">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <p>
                {t.rich('authWarning', {
                  bold: (chunks) => <strong>{chunks}</strong>,
                })}
              </p>
            </div>
          )}

          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label className="text-muted-foreground">
                {t('templateName')}
              </Label>
              <Input
                placeholder={t('namePlaceholder')}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                disabled={editingId !== null}
                className="border-border text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60"
              />
              <p className="text-muted-foreground text-xs">
                {editingId ? t('nameFixed') : t('nameHint')}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label
                  id="template-category-label"
                  className="text-muted-foreground"
                >
                  {t('category')}
                </Label>
                <Select
                  value={form.category}
                  onValueChange={(val) =>
                    setForm({
                      ...form,
                      category: val as MessageTemplate['category'],
                    })
                  }
                  items={CATEGORIES.map((cat) => ({ value: cat, label: cat }))}
                >
                  <SelectTrigger
                    className="border-border text-foreground w-full"
                    aria-labelledby="template-category-label"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-popover border-border">
                    {CATEGORIES.map((cat) => (
                      <SelectItem
                        key={cat}
                        value={cat}
                        className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                      >
                        {cat}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('language')}</Label>
                <Input
                  list="template-language-codes"
                  placeholder="en_US"
                  value={form.language}
                  onChange={(e) =>
                    setForm({ ...form, language: e.target.value })
                  }
                  disabled={editingId !== null}
                  className="border-border text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60"
                />
                <datalist id="template-language-codes">
                  {COMMON_LANGUAGE_CODES.map((code) => (
                    <option key={code} value={code} />
                  ))}
                </datalist>
                <p className="text-muted-foreground text-xs">
                  {editingId ? (
                    t('langFixed')
                  ) : (
                    <span>
                      {t.rich('langHint', {
                        code: (chunks) => <code>{chunks}</code>,
                      })}
                    </span>
                  )}
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <Label
                id="template-header-label"
                className="text-muted-foreground"
              >
                {t('header')}
              </Label>
              <Select
                value={form.header_format}
                onValueChange={(val) =>
                  // Preserve header_content, header_media_url, and
                  // header_sample across format switches. The submit
                  // payload builder only reads the field that matches
                  // the active format, so an orphan value on a hidden
                  // field is harmless — and keeping it lets the user
                  // switch formats to compare without losing typing.
                  setForm({
                    ...form,
                    header_format: (val || 'none') as HeaderFormat,
                  })
                }
                items={HEADER_FORMATS.map((type) => ({
                  value: type,
                  label:
                    type === 'none'
                      ? t('headerNone')
                      : type === 'text'
                        ? t('headerText')
                        : type === 'image'
                          ? t('headerImage')
                          : type === 'video'
                            ? t('headerVideo')
                            : t('headerDocument'),
                }))}
              >
                <SelectTrigger
                  className="border-border text-foreground w-full"
                  aria-labelledby="template-header-label"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-popover border-border">
                  {HEADER_FORMATS.map((type) => (
                    <SelectItem
                      key={type}
                      value={type}
                      className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                    >
                      {type === 'none'
                        ? t('headerNone')
                        : type === 'text'
                          ? t('headerText')
                          : type === 'image'
                            ? t('headerImage')
                            : type === 'video'
                              ? t('headerVideo')
                              : t('headerDocument')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {form.header_format === 'text' && (
                <div className="mt-2 space-y-2">
                  <Input
                    id="template-header-text"
                    aria-label={t('headerTextAria')}
                    placeholder={t.raw('headerTextPlaceholder')}
                    value={form.header_content}
                    onChange={(e) =>
                      setForm({ ...form, header_content: e.target.value })
                    }
                    maxLength={TEMPLATE_LIMITS.headerTextMaxLength}
                    className="border-border text-foreground placeholder:text-muted-foreground"
                  />
                  {headerVarCount > 0 && (
                    <Input
                      id="template-header-sample"
                      aria-label={t('headerSampleAria')}
                      placeholder={t.raw('headerSamplePlaceholder')}
                      value={form.header_sample}
                      onChange={(e) =>
                        setForm({ ...form, header_sample: e.target.value })
                      }
                      className="border-border text-foreground placeholder:text-muted-foreground"
                    />
                  )}
                </div>
              )}

              {headerNeedsMedia && isMediaHeaderKind(form.header_format) && (
                <div className="mt-2 space-y-2">
                  <div className="flex items-center gap-2">
                    <input
                      ref={headerFileRef}
                      type="file"
                      accept={headerMediaAccept(form.header_format)}
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleHeaderMediaFile(f);
                        e.target.value = '';
                      }}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploadingHeader}
                      onClick={() => headerFileRef.current?.click()}
                    >
                      {uploadingHeader ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Upload className="h-3.5 w-3.5" />
                      )}
                      {t(`uploadMedia.${form.header_format}`)}
                    </Button>
                    <span className="text-muted-foreground text-xs">
                      {t(`uploadHint.${form.header_format}`)}
                    </span>
                  </div>
                  <Input
                    placeholder={t('mediaUrlPlaceholder', {
                      format: form.header_format,
                    })}
                    value={form.header_media_url}
                    onChange={(e) =>
                      setForm({ ...form, header_media_url: e.target.value })
                    }
                    className="border-border text-foreground placeholder:text-muted-foreground"
                  />
                  {form.header_format === 'image' && form.header_media_url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={browserMediaUrl(form.header_media_url)}
                      alt={t('headerSampleAlt')}
                      className="border-border max-h-28 rounded-md border object-contain"
                    />
                  )}
                  {form.header_format === 'video' && form.header_media_url && (
                    <video
                      src={browserMediaUrl(form.header_media_url)}
                      controls
                      preload="metadata"
                      className="border-border max-h-40 rounded-md border bg-black"
                    />
                  )}
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    {form.header_format === 'image'
                      ? t('imageHint')
                      : t('mediaHint')}
                    {form.header_format === 'video' && t('videoHint')}
                    {form.header_format === 'document' && t('documentHint')}
                  </p>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('bodyText')}</Label>
              <Textarea
                placeholder={t.raw('bodyPlaceholder')}
                value={form.body_text}
                onChange={(e) =>
                  setForm({ ...form, body_text: e.target.value })
                }
                rows={4}
                maxLength={TEMPLATE_LIMITS.bodyMaxLength}
                className="border-border text-foreground placeholder:text-muted-foreground resize-none"
              />
              <p className="text-muted-foreground text-xs">
                {t.raw('bodyHint')}
              </p>

              {bodyVarCount > 0 && (
                <div className="space-y-1.5 pt-1">
                  <Label className="text-muted-foreground text-xs">
                    {t('sampleValues')}
                  </Label>
                  {form.body_samples.map((val, i) => {
                    const inputId = `template-body-sample-${i}`;
                    return (
                      <Input
                        key={i}
                        id={inputId}
                        aria-label={t('sampleAria', { var: `{{${i + 1}}}` })}
                        placeholder={t('samplePlaceholder', {
                          var: `{{${i + 1}}}`,
                        })}
                        value={val}
                        onChange={(e) => {
                          const next = [...form.body_samples];
                          next[i] = e.target.value;
                          setForm({ ...form, body_samples: next });
                        }}
                        className="border-border text-foreground placeholder:text-muted-foreground"
                      />
                    );
                  })}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">{t('footer')}</Label>
              <Input
                placeholder={t('footerPlaceholder')}
                value={form.footer_text}
                onChange={(e) =>
                  setForm({ ...form, footer_text: e.target.value })
                }
                maxLength={TEMPLATE_LIMITS.footerMaxLength}
                className="border-border text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-muted-foreground">{t('buttons')}</Label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={addButton}
                  disabled={
                    form.buttons.length >= TEMPLATE_LIMITS.maxButtonsTotal
                  }
                  className="border-border text-muted-foreground hover:bg-muted h-7 bg-transparent text-xs"
                >
                  <Plus className="size-3" />
                  {t('addButton')}
                </Button>
              </div>
              {form.buttons.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  {t('buttonsLimit', { max: TEMPLATE_LIMITS.maxButtonsTotal })}
                </p>
              ) : (
                <div className="space-y-2">
                  {form.buttons.map((btn, i) => (
                    <div
                      key={i}
                      className="border-border bg-muted/50 space-y-2 rounded border p-2"
                    >
                      <div className="flex items-center gap-2">
                        <Select
                          value={btn.type}
                          onValueChange={(val) => {
                            // Same null guard as the Header Select
                            // (per PR 148): @base-ui Select fires
                            // onValueChange(null) on deselect.
                            if (!val) return;
                            changeButtonType(i, val as TemplateButton['type']);
                          }}
                          items={[
                            { value: 'QUICK_REPLY', label: t('btnQuickReply') },
                            { value: 'URL', label: t('btnUrl') },
                            { value: 'PHONE_NUMBER', label: t('btnPhone') },
                            { value: 'COPY_CODE', label: t('btnCopyCode') },
                          ]}
                        >
                          <SelectTrigger
                            className="border-border text-foreground h-8 w-40 text-xs"
                            aria-label={t('buttonType')}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent className="bg-popover border-border">
                            <SelectItem
                              value="QUICK_REPLY"
                              className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                            >
                              {t('btnQuickReply')}
                            </SelectItem>
                            <SelectItem
                              value="URL"
                              className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                            >
                              {t('btnUrl')}
                            </SelectItem>
                            <SelectItem
                              value="PHONE_NUMBER"
                              className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                            >
                              {t('btnPhone')}
                            </SelectItem>
                            <SelectItem
                              value="COPY_CODE"
                              className="text-popover-foreground focus:bg-muted focus:text-popover-foreground"
                            >
                              {t('btnCopyCode')}
                            </SelectItem>
                          </SelectContent>
                        </Select>
                        <Input
                          placeholder={t('btnLabelPlaceholder')}
                          value={btn.text}
                          maxLength={TEMPLATE_LIMITS.buttonTextMaxLength}
                          onChange={(e) =>
                            updateButton(i, { text: e.target.value })
                          }
                          className="border-border text-foreground placeholder:text-muted-foreground h-8 flex-1 text-xs"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={tForm('removeButton', { number: i + 1 })}
                          onClick={() => removeButton(i)}
                          className="text-muted-foreground hover:bg-destructive-soft hover:text-destructive size-7"
                        >
                          <X className="size-3.5" />
                        </Button>
                      </div>
                      {btn.type === 'URL' && (
                        <div className="space-y-1 ps-1">
                          <Input
                            placeholder={t.raw('urlPlaceholder')}
                            value={btn.url}
                            onChange={(e) =>
                              updateButton(i, { url: e.target.value })
                            }
                            className="border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                          />
                          {extractVariableIndices(btn.url).length > 0 && (
                            <Input
                              placeholder={t.raw('urlSamplePlaceholder')}
                              value={btn.example ?? ''}
                              onChange={(e) =>
                                updateButton(i, { example: e.target.value })
                              }
                              className="border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                            />
                          )}
                        </div>
                      )}
                      {btn.type === 'PHONE_NUMBER' && (
                        <Input
                          placeholder={t('phonePlaceholder')}
                          value={btn.phone_number}
                          onChange={(e) =>
                            updateButton(i, { phone_number: e.target.value })
                          }
                          className="border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                        />
                      )}
                      {btn.type === 'COPY_CODE' && (
                        <Input
                          placeholder={t('codePlaceholder')}
                          value={btn.example}
                          onChange={(e) =>
                            updateButton(i, { example: e.target.value })
                          }
                          className="border-border text-foreground placeholder:text-muted-foreground h-8 text-xs"
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setDialogOpen(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              onClick={handleSubmit}
              disabled={submitting || form.category === 'Authentication'}
              className="bg-primary hover:bg-primary/90 text-primary-foreground"
            >
              {submitting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {editingId ? t('saving') : t('submitting')}
                </>
              ) : editingId ? (
                t('saveEdit')
              ) : (
                t('submitApproval')
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm "Submit to Meta". A row that cannot go as it is says why
          here instead of being refused. */}
      <Dialog
        open={templateToSubmit !== null}
        onOpenChange={(open) => {
          if (!open && !metaSubmittingId) setTemplateToSubmit(null);
        }}
      >
        <DialogContent className="bg-popover border-border sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">
              {t('submitToMetaTitle', { name: templateToSubmit?.name ?? '' })}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {submitBlock
                ? t(`submitBlocked.${submitBlock}`)
                : t('submitToMetaDesc')}
            </DialogDescription>
          </DialogHeader>
          {!submitBlock && templateToSubmit?.submission_error && (
            <p className="border-destructive/30 bg-destructive-soft text-destructive rounded border px-2 py-1.5 text-xs">
              {t('submitRefusedBefore', {
                reason: templateToSubmit.submission_error,
              })}
            </p>
          )}
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setTemplateToSubmit(null)}
              disabled={metaSubmittingId !== null}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            {!submitBlock && (
              <Button
                onClick={confirmSubmitToMeta}
                disabled={metaSubmittingId !== null}
              >
                {metaSubmittingId !== null ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    {t('submitting')}
                  </>
                ) : (
                  t('submitToMetaConfirm')
                )}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm-delete dialog. A template Meta has stays there, and the
          next Sync brings it back: said apart from one kept only here. */}
      <Dialog
        open={templateToDelete !== null}
        onOpenChange={(open) => {
          if (!open) setTemplateToDelete(null);
        }}
      >
        <DialogContent className="bg-popover border-border sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">
              {t('deleteDialogTitle')}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {templateToDelete?.meta_template_id
                ? t('deleteMetaDesc', { name: templateToDelete.name })
                : t('deleteLocalDesc', { name: templateToDelete?.name || '' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setTemplateToDelete(null)}
              disabled={deletingId !== null}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              onClick={confirmDelete}
              disabled={deletingId !== null}
              className="bg-red-600 text-white hover:bg-red-700"
            >
              {deletingId !== null ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('deleting')}
                </>
              ) : (
                t('delete')
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
