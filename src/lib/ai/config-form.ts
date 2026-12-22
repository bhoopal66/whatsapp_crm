import { AI_PROVIDER_DEFAULT_MODEL, AI_TIER_DEFAULT_MODELS } from './defaults';
import {
  AI_PROVIDERS,
  isAiProvider,
  isEmbeddingsProvider,
  type AiProvider,
  type EmbeddingsProvider,
} from './types';

/**
 * The AI Agents screen's config form (GET/POST /api/ai/config) as plain
 * values, so loading and the "unsaved changes" check are pure and
 * tested. Text fields hold what the inputs show; `aiConfigRequestBody`
 * turns them into the POST payload, and `buildAiSavePlan` decides what
 * Save sends.
 */
export const MASKED_KEY = '••••••••••••••••';

export interface AiConfigFormValues {
  provider: AiProvider;
  model: string;
  apiKey: string;
  keyEdited: boolean;
  embeddingsKey: string;
  embeddingsKeyEdited: boolean;
  /** Whose embeddings key it is (395): OpenAI, or OpenRouter serving the
   *  same OpenAI model. */
  embeddingsProvider: EmbeddingsProvider;
  /** "Remove key" was confirmed: Save deletes the stored embeddings key. */
  embeddingsKeyRemoved: boolean;
  systemPrompt: string;
  isActive: boolean;
  autoReplyEnabled: boolean;
  autoReplyCampaignOnly: boolean;
  maxPerConversation: number;
  /** '' = unassigned (shared queue). */
  handoffAgentId: string;
  /** One keyword per line. */
  escalationKeywords: string;
  /** '' = off. */
  retrievalMinScore: string;
  strictGrounding: boolean;
  handoffMessage: string;
  modelSmall: string;
  modelLarge: string;
  modelRouting: boolean;
  pauseOnAgentReply: boolean;
  replyOnAllNumbers: boolean;
  autoResumeMinutes: number | null;
  guardrailRetry: boolean;
  answerMode: 'generate' | 'approved';
  approvedMinScore: number;
  /** The warning is on; off saves `sensitive_data_reply` as null. */
  sensitiveReplyOn: boolean;
  sensitiveDataReply: string;
  /** '' = a keyword hand-over sends the hand-off message (396). */
  escalationMessage: string;
  /** null = off; else minutes a customer waits before the chat's owner
   *  gets an AI draft (432). */
  ownerDraftMinutes: number | null;
  /** The reply proof checklist is on (439). */
  replyProof: boolean;
  /** null = no length rule (439). */
  replyProofMaxWords: number | null;
  /** null = no question rule (439). */
  replyProofMaxQuestions: number | null;
}

/** The owner-draft waits the settings offer (432); null = off. */
export const OWNER_DRAFT_CHOICES: readonly (number | null)[] = [
  null,
  15,
  30,
  60,
  120,
];

/** The choices to show: a stored value that is not one shows as itself. */
export function ownerDraftChoices(
  current: number | null
): readonly (number | null)[] {
  return OWNER_DRAFT_CHOICES.includes(current)
    ? OWNER_DRAFT_CHOICES
    : [...OWNER_DRAFT_CHOICES, current];
}

/** The reply proof word limits the settings offer (439); null = no limit. */
export const PROOF_WORD_CHOICES: readonly (number | null)[] = [
  null,
  40,
  60,
  80,
  120,
  200,
  300,
  500,
];

/** The reply proof question limits the settings offer (439); null = none. */
export const PROOF_QUESTION_CHOICES: readonly (number | null)[] = [
  null,
  0,
  1,
  2,
  3,
  4,
  5,
];

export const APPROVED_MIN_SCORE_RANGE = { min: 0.5, max: 0.99 } as const;

function clampApprovedScore(n: number): number {
  const { min, max } = APPROVED_MIN_SCORE_RANGE;
  // A cleared input reads as 0: keep the default rather than saving the
  // lowest threshold, which would send the most answers.
  if (!Number.isFinite(n) || n <= 0) return 0.8;
  return Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
}

/** Switching the warning on pre-fills `defaultText` into a blank text. */
export function toggleSensitiveReply(
  values: AiConfigFormValues,
  on: boolean,
  defaultText: string
): AiConfigFormValues {
  return {
    ...values,
    sensitiveReplyOn: on,
    sensitiveDataReply:
      on && values.sensitiveDataReply.trim() === ''
        ? defaultText
        : values.sensitiveDataReply,
  };
}

/** A blank, unconfigured form (also what Remove resets to). */
export function emptyAiConfigForm(
  provider: AiProvider = 'openai'
): AiConfigFormValues {
  return {
    provider,
    model: AI_PROVIDER_DEFAULT_MODEL[provider],
    apiKey: '',
    keyEdited: false,
    embeddingsKey: '',
    embeddingsKeyEdited: false,
    embeddingsProvider: 'openai',
    embeddingsKeyRemoved: false,
    systemPrompt: '',
    isActive: false,
    autoReplyEnabled: false,
    autoReplyCampaignOnly: false,
    maxPerConversation: 3,
    handoffAgentId: '',
    escalationKeywords: '',
    retrievalMinScore: '',
    strictGrounding: false,
    handoffMessage: '',
    modelSmall: AI_TIER_DEFAULT_MODELS[provider].small,
    modelLarge: AI_TIER_DEFAULT_MODELS[provider].large,
    modelRouting: true,
    pauseOnAgentReply: true,
    // The column's default since 467.
    replyOnAllNumbers: true,
    autoResumeMinutes: null,
    guardrailRetry: true,
    answerMode: 'generate',
    approvedMinScore: 0.8,
    sensitiveReplyOn: false,
    sensitiveDataReply: '',
    escalationMessage: '',
    ownerDraftMinutes: null,
    replyProof: false,
    replyProofMaxWords: 120,
    replyProofMaxQuestions: 1,
  };
}

type Row = Record<string, unknown>;

/** The form for a configured GET /api/ai/config response. */
export function aiConfigFormFromResponse(data: Row): AiConfigFormValues {
  const provider: AiProvider = isAiProvider(data.provider)
    ? data.provider
    : 'openai';
  const tier = AI_TIER_DEFAULT_MODELS[provider];
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  return {
    provider,
    model: str(data.model),
    apiKey: data.has_key ? MASKED_KEY : '',
    keyEdited: false,
    embeddingsKey: data.has_embeddings_key ? MASKED_KEY : '',
    embeddingsKeyEdited: false,
    embeddingsProvider: isEmbeddingsProvider(data.embeddings_provider)
      ? data.embeddings_provider
      : 'openai',
    embeddingsKeyRemoved: false,
    systemPrompt: str(data.system_prompt),
    isActive: data.is_active === true,
    autoReplyEnabled: data.auto_reply_enabled === true,
    autoReplyCampaignOnly: data.auto_reply_campaign_only === true,
    maxPerConversation:
      typeof data.auto_reply_max_per_conversation === 'number'
        ? data.auto_reply_max_per_conversation
        : 3,
    handoffAgentId: str(data.handoff_agent_id),
    escalationKeywords: Array.isArray(data.escalation_keywords)
      ? data.escalation_keywords.join('\n')
      : '',
    retrievalMinScore:
      typeof data.retrieval_min_score === 'number'
        ? String(data.retrieval_min_score)
        : '',
    strictGrounding: data.strict_grounding === true,
    handoffMessage: str(data.handoff_message),
    modelSmall: str(data.model_small) || tier.small,
    modelLarge: str(data.model_large) || tier.large,
    modelRouting: data.model_routing !== false,
    pauseOnAgentReply: data.pause_on_agent_reply !== false,
    replyOnAllNumbers: data.reply_on_all_numbers === true,
    autoResumeMinutes:
      typeof data.auto_resume_minutes === 'number'
        ? data.auto_resume_minutes
        : null,
    guardrailRetry: data.guardrail_retry !== false,
    answerMode: data.answer_mode === 'approved' ? 'approved' : 'generate',
    approvedMinScore:
      typeof data.approved_min_score === 'number'
        ? data.approved_min_score
        : 0.8,
    sensitiveReplyOn:
      typeof data.sensitive_data_reply === 'string' &&
      data.sensitive_data_reply.trim() !== '',
    sensitiveDataReply: str(data.sensitive_data_reply),
    escalationMessage: str(data.escalation_message),
    ownerDraftMinutes:
      typeof data.owner_draft_minutes === 'number'
        ? data.owner_draft_minutes
        : null,
    replyProof: data.reply_proof === true,
    // Absent (a pre-439 answer) = the column defaults; null = no rule.
    replyProofMaxWords:
      data.reply_proof_max_words === undefined
        ? 120
        : typeof data.reply_proof_max_words === 'number'
          ? data.reply_proof_max_words
          : null,
    replyProofMaxQuestions:
      data.reply_proof_max_questions === undefined
        ? 1
        : typeof data.reply_proof_max_questions === 'number'
          ? data.reply_proof_max_questions
          : null,
  };
}

export type KeyField = 'apiKey' | 'embeddingsKey';

export type KeyFieldEvent =
  | { type: 'focus' }
  | { type: 'input'; value: string }
  | { type: 'blur' }
  | { type: 'remove' };

const KEY_FLAGS = {
  apiKey: 'keyEdited',
  embeddingsKey: 'embeddingsKeyEdited',
} as const;

/**
 * A masked key input's events, as form values. Focus changes nothing:
 * clearing the field on focus once marked it edited with a blank value,
 * and the next Save — from any tab, the form is shared — deleted the
 * stored embeddings key. A blank field therefore never clears a key;
 * only `remove` (the embeddings key's "Remove key") does.
 */
export function applyKeyFieldEvent(
  values: AiConfigFormValues,
  field: KeyField,
  event: KeyFieldEvent,
  hasStored: boolean
): AiConfigFormValues {
  const flag = KEY_FLAGS[field];
  switch (event.type) {
    case 'focus':
      return values;
    case 'input':
      // Typing into the mask keeps its bullets in the value.
      return {
        ...values,
        [field]: event.value.replaceAll('•', ''),
        [flag]: true,
      };
    case 'blur':
      if (!values[flag] || values[field].trim() !== '') return values;
      return {
        ...values,
        [field]: hasStored && !removed(values, field) ? MASKED_KEY : '',
        [flag]: false,
      };
    case 'remove':
      if (field !== 'embeddingsKey') return values;
      return {
        ...values,
        embeddingsKey: '',
        embeddingsKeyEdited: false,
        embeddingsKeyRemoved: true,
      };
  }
}

function removed(values: AiConfigFormValues, field: KeyField): boolean {
  return field === 'embeddingsKey' && values.embeddingsKeyRemoved;
}

/** A key the admin typed, or undefined (leave the stored one alone). */
function typedKey(edited: boolean, value: string): string | undefined {
  const key = value.trim();
  return edited && key !== '' ? key : undefined;
}

/** Will the account have an embeddings key once the form is saved? */
export function willHaveEmbeddingsKey(
  values: AiConfigFormValues,
  hasStored: boolean
): boolean {
  if (typedKey(values.embeddingsKeyEdited, values.embeddingsKey)) return true;
  return hasStored && !values.embeddingsKeyRemoved;
}

// A model field holds a provider default (or nothing) unless the admin
// typed their own model, so only then does a provider switch keep it.
// Every provider's default counts: DeepSeek → Anthropic must not keep
// 'deepseek-flash' as an Anthropic model.
function isDefaultModel(
  value: string,
  defaults: (p: AiProvider) => string
): boolean {
  return value.trim() === '' || AI_PROVIDERS.some((p) => value === defaults(p));
}

/** The provider dropdown changed: swap each model field that holds a
 *  default (or nothing) for the new provider's default, and empty the
 *  key field. A key is only ever sent to the provider it was entered
 *  for, so the new provider needs its own key typed in; going back to
 *  `storedKeyProvider` (the provider the saved key belongs to, null =
 *  no saved key) shows the saved key's mask again. */
export function switchAiProvider(
  values: AiConfigFormValues,
  next: AiProvider,
  storedKeyProvider: AiProvider | null = null
): AiConfigFormValues {
  if (next === values.provider) return values;
  const tier = AI_TIER_DEFAULT_MODELS[next];
  return {
    ...values,
    provider: next,
    apiKey: next === storedKeyProvider ? MASKED_KEY : '',
    keyEdited: false,
    model: isDefaultModel(values.model, (p) => AI_PROVIDER_DEFAULT_MODEL[p])
      ? AI_PROVIDER_DEFAULT_MODEL[next]
      : values.model,
    modelSmall: isDefaultModel(
      values.modelSmall,
      (p) => AI_TIER_DEFAULT_MODELS[p].small
    )
      ? tier.small
      : values.modelSmall,
    modelLarge: isDefaultModel(
      values.modelLarge,
      (p) => AI_TIER_DEFAULT_MODELS[p].large
    )
      ? tier.large
      : values.modelLarge,
  };
}

/** The embeddings provider select changed. Like `switchAiProvider`: the
 *  saved embeddings key belongs to `storedKeyProvider` (null = no saved
 *  key), so another provider starts with an empty key field and going
 *  back shows the saved key's mask again (unless it is being removed). */
export function switchEmbeddingsProvider(
  values: AiConfigFormValues,
  next: EmbeddingsProvider,
  storedKeyProvider: EmbeddingsProvider | null = null
): AiConfigFormValues {
  if (next === values.embeddingsProvider) return values;
  return {
    ...values,
    embeddingsProvider: next,
    embeddingsKey:
      next === storedKeyProvider && !values.embeddingsKeyRemoved
        ? MASKED_KEY
        : '',
    embeddingsKeyEdited: false,
  };
}

/**
 * Save's check of the embeddings switch rule (the server refuses the
 * same): a provider other than the saved key's needs a newly typed key,
 * unless the saved key is being removed. `storedKeyProvider` null = no
 * saved embeddings key.
 */
export function embeddingsSwitchNeedsKey(
  values: AiConfigFormValues,
  storedKeyProvider: EmbeddingsProvider | null
): boolean {
  if (storedKeyProvider === null || values.embeddingsKeyRemoved) return false;
  if (values.embeddingsProvider === storedKeyProvider) return false;
  return embeddingsKeyPayload(values) === undefined;
}

/** The embeddings key to send (test): undefined = the stored one. */
export function embeddingsKeyPayload(
  values: AiConfigFormValues
): string | undefined {
  return typedKey(values.embeddingsKeyEdited, values.embeddingsKey);
}

/** Which provider notes the Settings screen shows. */
export interface AiProviderHints {
  /** The provider processes and stores data in China (DeepSeek, 390). */
  dataInChina: boolean;
  /** The provider passes text on to the model's own host (OpenRouter,
   *  418). */
  routedToModelHost: boolean;
  /** The provider is the server's own Ollama (418): no key field. */
  selfHosted: boolean;
  /** The provider has no embeddings: meaning search needs a separate
   *  OpenAI key, else retrieval is keyword-only. */
  needsOpenAiForEmbeddings: boolean;
  /** The chat key itself can serve as the embeddings key, when the
   *  embeddings provider is the same company (OpenAI, or OpenRouter
   *  since 418). */
  sameKeyForEmbeddings: boolean;
}

export function aiProviderHints(provider: AiProvider): AiProviderHints {
  return {
    dataInChina: provider === 'deepseek',
    routedToModelHost: provider === 'openrouter',
    selfHosted: provider === 'ollama',
    needsOpenAiForEmbeddings: provider === 'deepseek' || provider === 'ollama',
    sameKeyForEmbeddings: provider === 'openai' || provider === 'openrouter',
  };
}

/** The API key to send (POST config / test): undefined = the stored one. */
export function apiKeyPayload(values: AiConfigFormValues): string | undefined {
  return typedKey(values.keyEdited, values.apiKey);
}

const FIELDS = Object.keys(emptyAiConfigForm()) as (keyof AiConfigFormValues)[];

/** The fields that differ between what was loaded and what is shown. */
export function changedAiConfigFields(
  loaded: AiConfigFormValues,
  current: AiConfigFormValues
): (keyof AiConfigFormValues)[] {
  return FIELDS.filter((f) => !Object.is(loaded[f], current[f]));
}

/** Does the form hold edits that Save would send? */
export function isAiConfigFormDirty(
  loaded: AiConfigFormValues,
  current: AiConfigFormValues
): boolean {
  return changedAiConfigFields(loaded, current).length > 0;
}

/** The POST /api/ai/config body for the form's values. */
export function aiConfigRequestBody(values: AiConfigFormValues) {
  return {
    provider: values.provider,
    model: values.model.trim(),
    // undefined = leave unchanged. A blank field never clears a key;
    // only a confirmed "Remove key" sends null.
    api_key: apiKeyPayload(values),
    // A key typed after "Remove key" replaces the stored one instead.
    embeddings_api_key:
      typedKey(values.embeddingsKeyEdited, values.embeddingsKey) ??
      (values.embeddingsKeyRemoved ? null : undefined),
    embeddings_provider: values.embeddingsProvider,
    system_prompt: values.systemPrompt.trim() || null,
    is_active: values.isActive,
    auto_reply_enabled: values.autoReplyEnabled,
    auto_reply_campaign_only: values.autoReplyCampaignOnly,
    auto_reply_max_per_conversation: values.maxPerConversation,
    handoff_agent_id: values.handoffAgentId || null,
    escalation_keywords: values.escalationKeywords,
    retrieval_min_score:
      values.retrievalMinScore.trim() === ''
        ? null
        : Number(values.retrievalMinScore),
    strict_grounding: values.strictGrounding,
    handoff_message: values.handoffMessage.trim() || null,
    model_small: values.modelSmall.trim() || null,
    model_large: values.modelLarge.trim() || null,
    model_routing: values.modelRouting,
    pause_on_agent_reply: values.pauseOnAgentReply,
    reply_on_all_numbers: values.replyOnAllNumbers,
    auto_resume_minutes: values.autoResumeMinutes,
    guardrail_retry: values.guardrailRetry,
    answer_mode: values.answerMode,
    approved_min_score: clampApprovedScore(values.approvedMinScore),
    sensitive_data_reply: values.sensitiveReplyOn
      ? values.sensitiveDataReply.trim() || null
      : null,
    escalation_message: values.escalationMessage.trim() || null,
    owner_draft_minutes: values.ownerDraftMinutes,
    reply_proof: values.replyProof,
    reply_proof_max_words: values.replyProofMaxWords,
    reply_proof_max_questions: values.replyProofMaxQuestions,
  };
}

/** What a GET /api/ai/config answer holds. */
export interface AiConfigLoad {
  configured: boolean;
  hasKey: boolean;
  hasEmbeddingsKey: boolean;
  values: AiConfigFormValues;
  /** The stored row's version: null when there is none yet, undefined
   *  when the server did not say (then a save is not compared). */
  updatedAt: string | null | undefined;
}

/**
 * Reads the GET /api/ai/config answer. Null when the load failed: an
 * error, or an answer that does not say whether the AI is configured.
 * That is never "not set up" — saving the empty form would replace the
 * stored prompt and switches.
 */
export function readAiConfigResponse(
  ok: boolean,
  data: unknown
): AiConfigLoad | null {
  if (!ok || !data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (typeof d.configured !== 'boolean') return null;
  return {
    configured: d.configured,
    hasKey: d.configured && Boolean(d.has_key),
    hasEmbeddingsKey: d.configured && Boolean(d.has_embeddings_key),
    values: d.configured ? aiConfigFormFromResponse(d) : emptyAiConfigForm(),
    updatedAt: !d.configured
      ? null
      : typeof d.updated_at === 'string'
        ? d.updated_at
        : undefined,
  };
}

/** What the server holds: the config and the explicit `ai_reply` route
 *  (null = no route row). */
export interface AiSavedState {
  configured: boolean;
  values: AiConfigFormValues;
  route: string | null;
}

/** What the form shows; `route` null = nothing picked yet. */
export interface AiCurrentState {
  values: AiConfigFormValues;
  route: string | null;
}

export interface AiSavePlan {
  /** The POST body, or null when the config needs no POST. */
  config: ReturnType<typeof aiConfigRequestBody> | null;
  /** The `ai_reply` route to PUT, or null for no PUT. */
  aiReplyRoute: string | null;
  dirty: boolean;
}

/**
 * What Save sends. "Only on" must end with an explicit `ai_reply` route:
 * without one, `resolveAiReplyChannel` answers on the thread's own number
 * whenever it shares the default number's provider, so with two Whapi
 * numbers the bot would answer on both. An account saved as "Only on"
 * with no route therefore shows the default number picked and is not
 * dirty, but its next save writes that number as the route.
 * "Every number" never touches the route.
 */
export function buildAiSavePlan(
  saved: AiSavedState,
  current: AiCurrentState,
  defaultRouteId: string | null
): AiSavePlan {
  const configChanged = isAiConfigFormDirty(saved.values, current.values);
  let aiReplyRoute: string | null = null;
  let routeChanged = false;
  if (!current.values.replyOnAllNumbers) {
    const pick = current.route ?? defaultRouteId;
    if (pick !== null && pick !== saved.route) aiReplyRoute = pick;
    routeChanged = pick !== (saved.route ?? defaultRouteId);
  }
  return {
    // A first save always POSTs; it is what creates the config.
    config:
      configChanged || !saved.configured
        ? aiConfigRequestBody(current.values)
        : null,
    aiReplyRoute,
    dirty: configChanged || routeChanged,
  };
}

/**
 * The saved state after a Save that ran `plan`: the config advances only
 * if its POST succeeded and the route only if its PUT did, so a failed
 * PUT stays dirty and the retry sends just the PUT.
 */
export function applyAiSaveResult(
  saved: AiSavedState,
  current: AiCurrentState,
  plan: AiSavePlan,
  outcome: { configSaved: boolean; routeSaved: boolean }
): AiSavedState {
  const configSaved = outcome.configSaved && plan.config !== null;
  const routeSaved = outcome.routeSaved && plan.aiReplyRoute !== null;
  return {
    configured: saved.configured || configSaved,
    values: configSaved ? current.values : saved.values,
    route: routeSaved ? plan.aiReplyRoute : saved.route,
  };
}
