'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import {
  CheckCircle2,
  ChevronRight,
  Info,
  Eye,
  EyeOff,
  Loader2,
  MessagesSquare,
  ShieldAlert,
  Sparkles,
  Trash2,
  UserRoundCheck,
} from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { AiKnowledgeCard } from '@/components/settings/ai-knowledge';
import { AiKnowledgeGapsCard } from '@/components/settings/ai-knowledge-gaps';
import { AiKbLearnSwitch } from '@/components/settings/ai-kb-learn-switch';
import type { KbEntry } from '@/lib/kb/types';
import type { ManagedSection } from '@/lib/brain-sync/types';
import { BrainManagedNotice } from '@/components/settings/brain-managed-notice';
import {
  AI_PROVIDER_DEFAULT_MODEL,
  AI_TIER_DEFAULT_MODELS,
} from '@/lib/ai/defaults';
import {
  APPROVED_MIN_SCORE_RANGE,
  aiProviderHints,
  ownerDraftChoices,
  toggleSensitiveReply,
  willHaveEmbeddingsKey,
} from '@/lib/ai/config-form';
import { AUTO_RESUME_CHOICES } from '@/lib/ai/outcomes';
import type { AiProvider, EmbeddingsProvider } from '@/lib/ai/types';
import { memberLabel } from '@/lib/account/members';
import { cn } from '@/lib/utils';
import type { AiConfigForm } from './use-ai-config-form';

// Select can't use an empty-string item value: sentinels map to null.
const HANDOFF_QUEUE = '__queue__';
const RESUME_NEVER = '__never__';
const OWNER_DRAFT_OFF = '__off__';
const PROOF_NO_LIMIT = '__none__';
/** The reply proof limits the settings offer (439); null = no limit. */
const PROOF_WORD_CHOICES: readonly (number | null)[] = [
  null,
  40,
  60,
  80,
  120,
  200,
];
const PROOF_QUESTION_CHOICES: readonly (number | null)[] = [null, 0, 1, 2, 3];

/** One of the reply proof checklist's limits, as a select (439). */
function ProofLimitSelect({
  id,
  label,
  value,
  choices,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  value: number | null;
  choices: readonly (number | null)[];
  onChange: (value: number | null) => void;
  disabled: boolean;
}) {
  const t = useTranslations('Settings.aiConfig');
  // A value saved some other way (the API) still shows as itself.
  const all = choices.includes(value) ? choices : [...choices, value];
  const labelOf = (n: number | null) =>
    n === null ? t('replyProofNoLimit') : String(n);
  return (
    <div className="flex items-center justify-between gap-4 ps-4">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value === null ? PROOF_NO_LIMIT : String(value)}
        onValueChange={(x) =>
          onChange(!x || x === PROOF_NO_LIMIT ? null : Number(x))
        }
        disabled={disabled}
      >
        <SelectTrigger id={id} className="w-32">
          <SelectValue>{labelOf(value)}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {all.map((n) => (
            <SelectItem
              key={n ?? PROOF_NO_LIMIT}
              value={n === null ? PROOF_NO_LIMIT : String(n)}
            >
              {labelOf(n)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

const PROVIDER_LABEL: Record<AiProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic (Claude)',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
};

const KEY_PLACEHOLDER: Record<AiProvider, string> = {
  openai: 'sk-...',
  anthropic: 'sk-ant-...',
  deepseek: 'sk-...',
  openrouter: 'sk-or-v1-...',
  // Ollama shows no key field (418).
  ollama: '',
};

const EMBEDDINGS_PROVIDER_LABEL: Record<EmbeddingsProvider, string> = {
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
};

const EMBEDDINGS_KEY_PLACEHOLDER: Record<EmbeddingsProvider, string> = {
  openai: 'sk-…',
  openrouter: 'sk-or-v1-…',
};

/** One tab's heading: a title and a one-line description. */
export function TabHead({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div className="mb-4">
      <h2 className="text-foreground text-lg font-semibold">{title}</h2>
      <p className="text-muted-foreground text-sm">{description}</p>
    </div>
  );
}

export function SwitchRow({
  title,
  description,
  checked,
  onCheckedChange,
  disabled,
}: {
  title: string;
  description: ReactNode;
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
  disabled: boolean;
}) {
  return (
    <div className="border-border flex items-center justify-between gap-4 rounded-md border p-3">
      <div>
        <p className="text-foreground text-sm font-medium">{title}</p>
        <p className="text-muted-foreground text-xs">{description}</p>
      </div>
      <Switch
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={title}
      />
    </div>
  );
}

/** A collapsed-by-default group for rarely needed controls. */
export function AdvancedSection({ children }: { children: ReactNode }) {
  const t = useTranslations('AiAgents');
  return (
    <details className="group border-border rounded-md border">
      <summary className="text-foreground flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-medium select-none">
        <ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90 rtl:rotate-180 rtl:group-open:rotate-90" />
        {t('advanced')}
      </summary>
      <div className="space-y-4 border-t px-3 py-3">{children}</div>
    </details>
  );
}

function GroupTitle({ icon, children }: { icon: ReactNode; children: string }) {
  return (
    <CardTitle className="flex items-center gap-2 text-base">
      {icon} {children}
    </CardTitle>
  );
}

// ------------------------------------------------------------------
// Assistant
// ------------------------------------------------------------------

export function AssistantSection({
  form,
  brainManaged = [],
}: {
  form: AiConfigForm;
  brainManaged?: ManagedSection[];
}) {
  const t = useTranslations('Settings.aiConfig');
  const ta = useTranslations('AiAgents');
  const [showKey, setShowKey] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const { values: v, set } = form;
  const disabled = !form.canEdit || form.saving;
  const hints = aiProviderHints(v.provider);

  return (
    <div className="space-y-6">
      <TabHead
        title={ta('tabs.assistant')}
        description={ta('desc.assistant')}
      />
      <SwitchRow
        title={ta('assistantOn')}
        description={t('enableAssistantDesc')}
        checked={v.isActive}
        onCheckedChange={(x) => set('isActive', x)}
        disabled={disabled}
      />

      <Card>
        <CardHeader>
          <GroupTitle icon={<Sparkles className="text-primary h-4 w-4" />}>
            {t('providerAndKey')}
          </GroupTitle>
          <CardDescription>{t('encryptionNotice')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label id="ai-provider-label">{t('provider')}</Label>
              <Select
                value={v.provider}
                onValueChange={(x) => form.changeProvider(x as AiProvider)}
                disabled={disabled}
              >
                <SelectTrigger aria-labelledby="ai-provider-label">
                  <SelectValue>{PROVIDER_LABEL[v.provider]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="openai">
                    {PROVIDER_LABEL.openai}
                  </SelectItem>
                  <SelectItem value="anthropic">
                    {PROVIDER_LABEL.anthropic}
                  </SelectItem>
                  {/* The China note sits on the choice itself, so it is
                      read before DeepSeek is picked. */}
                  <SelectItem value="deepseek">
                    {t('deepseekOption')}
                  </SelectItem>
                  <SelectItem value="openrouter">
                    {t('openrouterOption')}
                  </SelectItem>
                  <SelectItem value="ollama">{t('ollamaOption')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="ai-model">{t('model')}</Label>
              <Input
                id="ai-model"
                value={v.model}
                onChange={(e) => set('model', e.target.value)}
                placeholder={AI_PROVIDER_DEFAULT_MODEL[v.provider]}
                disabled={disabled}
              />
            </div>
          </div>

          {hints.dataInChina ? (
            <p className="bg-warning-soft text-warning flex items-start gap-2 rounded-md px-3 py-2 text-xs">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t('deepseekChinaNote')}</span>
            </p>
          ) : null}
          {hints.routedToModelHost ? (
            <p className="bg-info-soft text-info flex items-start gap-2 rounded-md px-3 py-2 text-xs">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t('openrouterNote')}</span>
            </p>
          ) : null}
          {hints.selfHosted ? (
            <p className="text-muted-foreground flex items-start gap-2 text-xs">
              <Info className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t('ollamaNote')}</span>
            </p>
          ) : null}
          {hints.needsOpenAiForEmbeddings ? (
            <p className="text-muted-foreground flex items-start gap-2 text-xs">
              <Info className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t('embeddingsNeedOpenAi')}</span>
            </p>
          ) : null}

          {hints.selfHosted ? (
            <Button
              variant="outline"
              onClick={() => void form.test()}
              disabled={disabled || form.testing}
            >
              {form.testing ? (
                <Loader2 className="me-2 h-4 w-4 animate-spin" />
              ) : (
                <CheckCircle2 className="me-2 h-4 w-4" />
              )}
              {t('testConnection')}
            </Button>
          ) : (
            <div className="space-y-2">
              <Label htmlFor="ai-key">{t('apiKey')}</Label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <Input
                    id="ai-key"
                    type={showKey ? 'text' : 'password'}
                    value={v.apiKey}
                    onChange={(e) =>
                      form.keyEvent('apiKey', {
                        type: 'input',
                        value: e.target.value,
                      })
                    }
                    onBlur={() => form.keyEvent('apiKey', { type: 'blur' })}
                    placeholder={KEY_PLACEHOLDER[v.provider]}
                    disabled={disabled}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((s) => !s)}
                    aria-label={t(showKey ? 'hideKey' : 'showKey')}
                    className="text-muted-foreground hover:text-foreground absolute end-2 top-1/2 -translate-y-1/2"
                    tabIndex={-1}
                  >
                    {showKey ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
                <Button
                  variant="outline"
                  onClick={() => void form.test()}
                  disabled={disabled || form.testing}
                >
                  {form.testing ? (
                    <Loader2 className="me-2 h-4 w-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="me-2 h-4 w-4" />
                  )}
                  {t('testKey')}
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{ta('modelsTitle')}</CardTitle>
          <CardDescription>{ta('modelsDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <SwitchRow
            title={t('modelRouting')}
            description={t('modelRoutingDesc')}
            checked={v.modelRouting}
            onCheckedChange={(x) => set('modelRouting', x)}
            disabled={disabled}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="ai-model-small">{t('smallModel')}</Label>
              <Input
                id="ai-model-small"
                value={v.modelSmall}
                onChange={(e) => set('modelSmall', e.target.value)}
                placeholder={AI_TIER_DEFAULT_MODELS[v.provider].small}
                disabled={disabled}
              />
              <p className="text-muted-foreground text-xs">
                {t('smallModelDesc')}
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="ai-model-large">{t('largeModel')}</Label>
              <Input
                id="ai-model-large"
                value={v.modelLarge}
                onChange={(e) => set('modelLarge', e.target.value)}
                placeholder={AI_TIER_DEFAULT_MODELS[v.provider].large}
                disabled={disabled}
              />
              <p className="text-muted-foreground text-xs">
                {t('largeModelDesc')}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      <BrainManagedNotice sections={['system_prompt']} managed={brainManaged} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('businessContext')}</CardTitle>
          <CardDescription>{t('behaviourDesc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <Textarea
            id="ai-prompt"
            aria-label={t('businessContext')}
            value={v.systemPrompt}
            onChange={(e) => set('systemPrompt', e.target.value)}
            placeholder={t('promptPlaceholder')}
            rows={6}
            disabled={disabled}
          />
        </CardContent>
      </Card>

      {form.configured ? (
        <div>
          <Button
            variant="ghost"
            onClick={() => setConfirmRemove(true)}
            disabled={!form.canEdit || form.removing}
            className="text-destructive hover:text-destructive"
          >
            {form.removing ? (
              <Loader2 className="me-2 h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="me-2 h-4 w-4" />
            )}
            {t('remove')}
          </Button>
          <ConfirmDialog
            open={confirmRemove}
            onOpenChange={setConfirmRemove}
            title={t('removeConfirmTitle')}
            description={t('removeConfirmBody')}
            cancelLabel={t('removeConfirmCancel')}
            confirmLabel={t('removeConfirmAction')}
            onConfirm={() => {
              setConfirmRemove(false);
              void form.remove();
            }}
            destructive
          />
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------
// Auto-reply
// ------------------------------------------------------------------

export function AutoReplySection({
  form,
  brainManaged = [],
}: {
  form: AiConfigForm;
  brainManaged?: ManagedSection[];
}) {
  const t = useTranslations('Settings.aiConfig');
  const ta = useTranslations('AiAgents');
  const { values: v, set } = form;
  const disabled = !form.canEdit || form.saving;
  const off = disabled || !v.autoReplyEnabled;

  const resumeLabel = (minutes: number | null) =>
    minutes === null
      ? t('autoResumeNever')
      : minutes % 60 === 0
        ? t('autoResumeHours', { count: minutes / 60 })
        : t('autoResumeMinutes', { count: minutes });
  // A value saved through the API that is not a choice shows as itself.
  const resumeChoices = AUTO_RESUME_CHOICES.includes(v.autoResumeMinutes)
    ? AUTO_RESUME_CHOICES
    : [...AUTO_RESUME_CHOICES, v.autoResumeMinutes];
  const ownerDraftLabel = (minutes: number | null) =>
    minutes === null
      ? t('ownerDraftOff')
      : t('ownerDraftMinutes', { count: minutes });

  // "Only on" always names one number: with no explicit route saved the
  // default number is preselected, and saving pins it (buildAiSavePlan).
  const pickedNumber = form.aiReplyRoute ?? form.defaultRouteId;
  const routeLabel =
    pickedNumber === null
      ? null
      : (form.numbers.find((n) => n.id === pickedNumber)?.name ?? pickedNumber);

  return (
    <div className="space-y-6">
      <TabHead
        title={ta('tabs.auto-reply')}
        description={ta('desc.auto-reply')}
      />

      <BrainManagedNotice
        sections={[
          'handoff_message',
          'escalation_keywords',
          'sensitive_data_reply',
          'escalation_message',
        ]}
        managed={brainManaged}
      />

      <SwitchRow
        title={t('autoReply')}
        description={v.isActive ? t('autoReplyDesc') : ta('assistantFirst')}
        checked={v.autoReplyEnabled}
        onCheckedChange={(x) => set('autoReplyEnabled', x)}
        disabled={disabled || !v.isActive}
      />

      <Card>
        <CardHeader>
          <GroupTitle icon={<Sparkles className="text-primary h-4 w-4" />}>
            {ta('answerMode.title')}
          </GroupTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <RadioGroup
            aria-label={ta('answerMode.title')}
            value={v.answerMode}
            onValueChange={(x) =>
              set('answerMode', x === 'approved' ? 'approved' : 'generate')
            }
            disabled={disabled}
            className="gap-2"
          >
            {(['generate', 'approved'] as const).map((mode) => (
              <label
                key={mode}
                className={cn(
                  'border-border flex cursor-pointer items-start gap-3 rounded-md border p-3',
                  v.answerMode === mode &&
                    'border-primary-soft-2 bg-primary-soft',
                  disabled && 'cursor-not-allowed opacity-60'
                )}
              >
                <RadioGroupItem value={mode} className="mt-0.5" />
                <span className="min-w-0 flex-1 space-y-2">
                  <span className="text-foreground block text-sm font-medium">
                    {ta(`answerMode.${mode}`)}
                  </span>
                  <span className="text-muted-foreground block text-xs">
                    {ta(`answerMode.${mode}Desc`)}
                  </span>
                </span>
              </label>
            ))}
          </RadioGroup>
          {v.answerMode === 'approved' ? (
            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="ai-approved-score">
                  {ta('answerMode.minScore')}
                </Label>
                <p className="text-muted-foreground text-xs">
                  {ta('answerMode.minScoreHelp')}
                </p>
              </div>
              <Input
                id="ai-approved-score"
                type="number"
                step={0.01}
                min={APPROVED_MIN_SCORE_RANGE.min}
                max={APPROVED_MIN_SCORE_RANGE.max}
                value={v.approvedMinScore}
                onChange={(e) =>
                  set('approvedMinScore', Number(e.target.value))
                }
                disabled={disabled}
                className="w-24"
              />
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <GroupTitle icon={<ShieldAlert className="text-primary h-4 w-4" />}>
            {ta('sensitive.title')}
          </GroupTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <SwitchRow
            title={ta('sensitive.switch')}
            description={ta('sensitive.help')}
            checked={v.sensitiveReplyOn}
            onCheckedChange={(x) => {
              const next = toggleSensitiveReply(
                v,
                x,
                ta('sensitive.defaultText')
              );
              set('sensitiveReplyOn', next.sensitiveReplyOn);
              set('sensitiveDataReply', next.sensitiveDataReply);
            }}
            disabled={disabled}
          />
          {v.sensitiveReplyOn ? (
            <Textarea
              aria-label={ta('sensitive.text')}
              value={v.sensitiveDataReply}
              onChange={(e) => set('sensitiveDataReply', e.target.value)}
              maxLength={1000}
              rows={4}
              disabled={disabled}
            />
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <GroupTitle
            icon={<MessagesSquare className="text-primary h-4 w-4" />}
          >
            {ta('whichChats')}
          </GroupTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <p className="text-foreground text-sm font-medium" id="ai-reply-on">
              {ta('replyOn.title')}
            </p>
            {!v.autoReplyEnabled ? (
              <p className="text-muted-foreground text-xs">
                {ta('replyOn.whenOff')}
              </p>
            ) : null}
            {/* Editable while auto-reply is off, so it is set before the
                bot starts. */}
            <RadioGroup
              aria-labelledby="ai-reply-on"
              value={v.replyOnAllNumbers ? 'all' : 'only'}
              onValueChange={(x) => set('replyOnAllNumbers', x === 'all')}
              disabled={disabled}
              className="gap-2"
            >
              {(['all', 'only'] as const).map((mode) => (
                <label
                  key={mode}
                  className={cn(
                    'border-border flex cursor-pointer items-start gap-3 rounded-md border p-3',
                    (v.replyOnAllNumbers ? 'all' : 'only') === mode &&
                      'border-primary-soft-2 bg-primary-soft',
                    disabled && 'cursor-not-allowed opacity-60'
                  )}
                >
                  <RadioGroupItem value={mode} className="mt-0.5" />
                  <span className="min-w-0 flex-1 space-y-2">
                    <span className="text-foreground block text-sm font-medium">
                      {ta(`replyOn.${mode}`)}
                    </span>
                    <span className="text-muted-foreground block text-xs">
                      {ta(`replyOn.${mode}Desc`)}
                    </span>
                    {mode === 'only' && !v.replyOnAllNumbers ? (
                      <>
                        <Select
                          value={pickedNumber}
                          onValueChange={(x) => {
                            if (x) form.setAiReplyRoute(x);
                          }}
                          disabled={disabled}
                        >
                          <SelectTrigger
                            className="w-full sm:max-w-xs"
                            aria-label={ta('replyOn.only')}
                          >
                            <SelectValue>{routeLabel}</SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            {form.numbers.map((n) => (
                              <SelectItem key={n.id} value={n.id}>
                                {n.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {form.savedAiReplyRoute === null ? (
                          <span className="text-muted-foreground block text-xs">
                            {ta('replyOn.lockHint')}
                          </span>
                        ) : null}
                      </>
                    ) : null}
                  </span>
                </label>
              ))}
            </RadioGroup>
          </div>

          <SwitchRow
            title={t('campaignOnly')}
            description={t('campaignOnlyDesc')}
            checked={v.autoReplyCampaignOnly}
            onCheckedChange={(x) => set('autoReplyCampaignOnly', x)}
            disabled={off}
          />

          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="ai-max">{t('maxAutoReplies')}</Label>
              <p className="text-muted-foreground text-xs">
                {t('maxAutoRepliesDesc')}
              </p>
            </div>
            <Input
              id="ai-max"
              type="number"
              min={1}
              max={20}
              value={v.maxPerConversation}
              onChange={(e) =>
                set(
                  'maxPerConversation',
                  Math.min(20, Math.max(1, Number(e.target.value) || 1))
                )
              }
              disabled={off}
              className="w-20"
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <GroupTitle
            icon={<UserRoundCheck className="text-primary h-4 w-4" />}
          >
            {ta('handOver')}
          </GroupTitle>
          <CardDescription>{t('handoverDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="ai-handoff">{t('handoffTo')}</Label>
            <p className="text-muted-foreground text-xs">
              {t('handoffToDesc')}
            </p>
            <Select
              value={v.handoffAgentId || HANDOFF_QUEUE}
              onValueChange={(x) =>
                set('handoffAgentId', !x || x === HANDOFF_QUEUE ? '' : x)
              }
              disabled={off}
            >
              <SelectTrigger id="ai-handoff">
                <SelectValue>
                  {(() => {
                    const m = form.members.find(
                      (m) => m.user_id === v.handoffAgentId
                    );
                    return m ? memberLabel(m) : t('handoffQueue');
                  })()}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={HANDOFF_QUEUE}>
                  {t('handoffQueue')}
                </SelectItem>
                {/* Deactivated members (069) can't take a hand-off —
                    except one already saved here. */}
                {form.members
                  .filter(
                    (m) => !m.deactivated_at || m.user_id === v.handoffAgentId
                  )
                  .map((m) => (
                    <SelectItem key={m.user_id} value={m.user_id}>
                      {memberLabel(m)}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="ai-handoff-message">{t('handoffMessage')}</Label>
            <p className="text-muted-foreground text-xs">
              {t('handoffMessageDesc')}
            </p>
            <Textarea
              id="ai-handoff-message"
              value={v.handoffMessage}
              onChange={(e) => set('handoffMessage', e.target.value)}
              placeholder={t('handoffMessagePlaceholder')}
              rows={3}
              maxLength={1000}
              // Also the playground's and the chat tests' hand-over reply.
              disabled={disabled}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="ai-escalation">{t('escalationKeywords')}</Label>
            <p className="text-muted-foreground text-xs">
              {t('escalationKeywordsDesc')}
            </p>
            <Textarea
              id="ai-escalation"
              value={v.escalationKeywords}
              onChange={(e) => set('escalationKeywords', e.target.value)}
              placeholder={t('escalationKeywordsPlaceholder')}
              rows={4}
              // Also the playground's and the chat tests' first gate.
              disabled={disabled}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="ai-escalation-message">
              {t('escalationMessage')}
            </Label>
            <p className="text-muted-foreground text-xs">
              {t('escalationMessageDesc')}
            </p>
            <Textarea
              id="ai-escalation-message"
              value={v.escalationMessage}
              onChange={(e) => set('escalationMessage', e.target.value)}
              rows={3}
              maxLength={1000}
              // Also the playground's and the chat tests' keyword reply.
              disabled={disabled}
            />
          </div>

          <SwitchRow
            title={t('pauseOnAgentReply')}
            description={t('pauseOnAgentReplyDesc')}
            checked={v.pauseOnAgentReply}
            onCheckedChange={(x) => set('pauseOnAgentReply', x)}
            disabled={disabled}
          />

          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="ai-auto-resume">{t('autoResume')}</Label>
              <p className="text-muted-foreground text-xs">
                {t('autoResumeDesc')}
              </p>
            </div>
            <Select
              value={
                v.autoResumeMinutes === null
                  ? RESUME_NEVER
                  : String(v.autoResumeMinutes)
              }
              onValueChange={(x) =>
                set(
                  'autoResumeMinutes',
                  !x || x === RESUME_NEVER ? null : Number(x)
                )
              }
              disabled={disabled || !v.pauseOnAgentReply}
            >
              <SelectTrigger id="ai-auto-resume" className="w-32">
                <SelectValue>{resumeLabel(v.autoResumeMinutes)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {resumeChoices.map((m) => (
                  <SelectItem
                    key={m ?? RESUME_NEVER}
                    value={m === null ? RESUME_NEVER : String(m)}
                  >
                    {resumeLabel(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="ai-owner-draft">{t('ownerDraft')}</Label>
              <p className="text-muted-foreground text-xs">
                {t('ownerDraftDesc')}
              </p>
            </div>
            <Select
              value={
                v.ownerDraftMinutes === null
                  ? OWNER_DRAFT_OFF
                  : String(v.ownerDraftMinutes)
              }
              onValueChange={(x) =>
                set(
                  'ownerDraftMinutes',
                  !x || x === OWNER_DRAFT_OFF ? null : Number(x)
                )
              }
              disabled={disabled}
            >
              <SelectTrigger id="ai-owner-draft" className="w-32">
                <SelectValue>
                  {ownerDraftLabel(v.ownerDraftMinutes)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {ownerDraftChoices(v.ownerDraftMinutes).map((m) => (
                  <SelectItem
                    key={m ?? OWNER_DRAFT_OFF}
                    value={m === null ? OWNER_DRAFT_OFF : String(m)}
                  >
                    {ownerDraftLabel(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <SwitchRow
            title={t('replyProof')}
            description={t('replyProofDesc')}
            checked={v.replyProof}
            onCheckedChange={(x) => set('replyProof', x)}
            disabled={disabled}
          />
          <ProofLimitSelect
            id="ai-proof-words"
            label={t('replyProofMaxWords')}
            value={v.replyProofMaxWords}
            choices={PROOF_WORD_CHOICES}
            onChange={(x) => set('replyProofMaxWords', x)}
            disabled={disabled || !v.replyProof}
          />
          <ProofLimitSelect
            id="ai-proof-questions"
            label={t('replyProofMaxQuestions')}
            value={v.replyProofMaxQuestions}
            choices={PROOF_QUESTION_CHOICES}
            onChange={(x) => set('replyProofMaxQuestions', x)}
            disabled={disabled || !v.replyProof}
          />
        </CardContent>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------
// Knowledge
// ------------------------------------------------------------------

export function KnowledgeSection({
  form,
  onWriteAnswer,
  brainManaged = [],
}: {
  form: AiConfigForm;
  brainManaged?: ManagedSection[];
  /** Opens the Answers tab's editor on a draft made from a gap topic. */
  onWriteAnswer?: (entry: KbEntry) => void;
}) {
  const t = useTranslations('Settings.aiConfig');
  const ta = useTranslations('AiAgents');
  const [confirmRemoveKey, setConfirmRemoveKey] = useState(false);
  const { values: v, set } = form;
  const disabled = !form.canEdit || form.saving;

  return (
    <div className="space-y-6">
      <TabHead
        title={ta('tabs.knowledge')}
        description={ta('desc.knowledge')}
      />

      <BrainManagedNotice
        sections={['strict_grounding']}
        managed={brainManaged}
      />

      <SwitchRow
        title={t('strictGrounding')}
        description={t('strictGroundingDesc')}
        checked={v.strictGrounding}
        onCheckedChange={(x) => set('strictGrounding', x)}
        disabled={disabled || !v.isActive}
      />

      <AiKnowledgeCard
        accountId={form.accountId}
        canEdit={form.canEdit}
        hasEmbeddingsKey={willHaveEmbeddingsKey(v, form.hasStoredEmbeddingsKey)}
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('embeddingsKey')}</CardTitle>
          <CardDescription>{t('optionalSemanticSearch')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label id="ai-embeddings-provider-label">
              {t('embeddingsProvider')}
            </Label>
            <Select
              value={v.embeddingsProvider}
              onValueChange={(x) =>
                form.changeEmbeddingsProvider(x as EmbeddingsProvider)
              }
              disabled={disabled}
            >
              <SelectTrigger
                className="sm:w-64"
                aria-labelledby="ai-embeddings-provider-label"
              >
                <SelectValue>
                  {EMBEDDINGS_PROVIDER_LABEL[v.embeddingsProvider]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="openai">
                  {EMBEDDINGS_PROVIDER_LABEL.openai}
                </SelectItem>
                <SelectItem value="openrouter">
                  {EMBEDDINGS_PROVIDER_LABEL.openrouter}
                </SelectItem>
              </SelectContent>
            </Select>
            {v.embeddingsProvider === 'openrouter' ? (
              <p className="text-muted-foreground text-xs">
                {t('embeddingsOpenRouterNote')}
              </p>
            ) : null}
          </div>
          <div className="space-y-2">
            <div className="flex gap-2">
              <Input
                id="ai-embeddings-key"
                aria-label={t('embeddingsKey')}
                type="password"
                value={v.embeddingsKey}
                onChange={(e) =>
                  form.keyEvent('embeddingsKey', {
                    type: 'input',
                    value: e.target.value,
                  })
                }
                onBlur={() => form.keyEvent('embeddingsKey', { type: 'blur' })}
                placeholder={EMBEDDINGS_KEY_PLACEHOLDER[v.embeddingsProvider]}
                disabled={disabled}
                autoComplete="off"
                className="flex-1"
              />
              <Button
                type="button"
                variant="outline"
                onClick={() => void form.testEmbeddings()}
                disabled={
                  disabled ||
                  form.testingEmbeddings ||
                  (v.embeddingsKeyRemoved && !v.embeddingsKeyEdited)
                }
              >
                {form.testingEmbeddings ? (
                  <Loader2 className="me-2 h-4 w-4 animate-spin" />
                ) : (
                  <CheckCircle2 className="me-2 h-4 w-4" />
                )}
                {t('testKey')}
              </Button>
              {form.hasStoredEmbeddingsKey && !v.embeddingsKeyRemoved && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setConfirmRemoveKey(true)}
                  disabled={disabled}
                >
                  {t('removeEmbeddingsKey')}
                </Button>
              )}
            </div>
            {v.embeddingsKeyRemoved && !v.embeddingsKeyEdited && (
              <p className="text-destructive text-xs">
                {t('embeddingsKeyRemoved')}
              </p>
            )}
            <p className="text-muted-foreground text-xs">
              {t('embeddingsHint', {
                sameKeyText:
                  aiProviderHints(v.provider).sameKeyForEmbeddings &&
                  v.embeddingsProvider === v.provider
                    ? t('sameKeyText')
                    : '',
              })}
            </p>
            {aiProviderHints(v.provider).needsOpenAiForEmbeddings ? (
              <p className="text-muted-foreground text-xs">
                {t('embeddingsNeedOpenAi')}
              </p>
            ) : null}
            <ConfirmDialog
              open={confirmRemoveKey}
              onOpenChange={setConfirmRemoveKey}
              title={t('removeEmbeddingsKeyTitle')}
              description={t('removeEmbeddingsKeyBody')}
              cancelLabel={t('removeEmbeddingsKeyCancel')}
              confirmLabel={t('removeEmbeddingsKey')}
              onConfirm={() => {
                form.keyEvent('embeddingsKey', { type: 'remove' });
                setConfirmRemoveKey(false);
              }}
              destructive
            />
          </div>

          <AdvancedSection>
            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="ai-threshold">{t('retrievalThreshold')}</Label>
                <p className="text-muted-foreground text-xs">
                  {t('retrievalThresholdDesc')} {ta('needsEmbeddingsKey')}
                </p>
              </div>
              <Input
                id="ai-threshold"
                type="number"
                min={0}
                max={1}
                step={0.05}
                value={v.retrievalMinScore}
                onChange={(e) => set('retrievalMinScore', e.target.value)}
                placeholder={t('retrievalThresholdOff')}
                // The playground and the chat tests read it too: editable
                // while auto-reply is off, so it can be tuned before.
                disabled={disabled}
                className="w-24"
              />
            </div>
          </AdvancedSection>
        </CardContent>
      </Card>

      <AiKnowledgeGapsCard
        accountId={form.accountId}
        canEdit={form.canEdit}
        onWriteAnswer={onWriteAnswer}
      />

      {/* Keyed: another workspace's setting never shows while its own loads. */}
      <AiKbLearnSwitch
        key={form.accountId}
        accountId={form.accountId}
        canEdit={form.canEdit}
      />
    </div>
  );
}

/** The guardrail's "rewrite once" switch, mounted in the safety panel. */
export function GuardrailRetryRow({ form }: { form: AiConfigForm }) {
  const t = useTranslations('Settings.aiConfig');
  return (
    <SwitchRow
      title={t('guardrailRetry')}
      description={t('guardrailRetryDesc')}
      checked={form.values.guardrailRetry}
      onCheckedChange={(x) => form.set('guardrailRetry', x)}
      // The safety panel mounts this outside the form tabs, so it must
      // refuse edits itself until the config was read.
      disabled={!form.canEdit || form.saving || form.loading || form.loadError}
    />
  );
}
