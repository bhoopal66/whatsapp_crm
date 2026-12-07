'use client';

import { MAX_RUN_STEPS, MAX_RUN_WEBHOOKS } from '@/lib/automations/limits';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  headerTakesValue,
  resolveTemplateValues,
  valuesByPlaceholder,
  type TemplateStepValues,
} from '@/lib/automations/template-values';
import { renderTemplateBody } from '@/lib/whatsapp/template-body';
import { extractVariableKeys } from '@/lib/whatsapp/template-validators';
import {
  broadcastTemplateSendsFrom,
  templateOptions,
  type TemplateSendsFrom,
} from '@/lib/whatsapp/template-offer';
import { useAccountNumbers } from '@/hooks/use-whatsapp-numbers';
import { triggerRuns } from '@/lib/automations/trigger-meta';
import {
  CONDITION_CONTACT_FIELDS,
  isConditionContactField,
} from '@/lib/automations/contact-fields';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ChevronDown,
  Plus,
  Trash2,
  GripVertical,
  MessageSquare,
  FileText,
  Tag,
  UserCheck,
  PencilLine,
  Briefcase,
  Hourglass,
  GitBranch,
  Webhook,
  CircleSlash,
  Zap,
  Loader2,
  ArrowDown,
  ArrowUp,
  MousePointerClick,
  List,
  MessagesSquare,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { TimePicker } from '@/components/ui/time-picker';
import { MeaningTriggerFields } from '@/components/insights/meaning-trigger-fields';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type {
  AccountMember,
  AutomationStepType,
  AutomationTriggerType,
  CustomField,
  InteractiveMessagePayload,
  KeywordMatchTriggerConfig,
  MessageTemplate,
} from '@/types';
import {
  InteractiveBuilder,
  blankButtonsPayload,
  blankListPayload,
} from '@/components/interactive/interactive-builder';
import { interactivePayloadPreviewText } from '@/lib/whatsapp/interactive';
import { createClient } from '@/lib/supabase/client';
import { staffOnly } from '@/lib/account/members';
import { rotationPeople } from '@/lib/assignment/ui';
import { AssignmentPeoplePicker } from '@/components/assignment/people-picker';
import { useChatTags } from '@/hooks/use-chat-tags';
import { useAuth } from '@/hooks/use-auth';
import { chatTagColor } from '@/lib/chat-tags/style';
import {
  childPath,
  insertAt,
  mapAtPath,
  moveAt,
  removeAt,
  type ParentScope,
  type StepPath,
} from '@/lib/automations/builder-tree';
import {
  buildSchedule,
  DEFAULT_SCHEDULE,
  DEFAULT_SCHEDULE_TIME,
  DEFAULT_TIME_RANGE,
  formatTimeRange,
  parseSchedule,
  parseTimeRange,
  SCHEDULE_MODES,
  type ScheduleMode,
} from '@/lib/automations/schedule';
import { cn } from '@/lib/utils';

// ------------------------------------------------------------
// Types (builder-local — mirror the flattened rows we POST)
// ------------------------------------------------------------

export interface BuilderStep {
  /** Client id, for addressing in the editor. */
  cid: string;
  /** The step's database id, kept across saves: a run waiting at this
   *  step finds it again. Made here for a new step. */
  id?: string;
  step_type: AutomationStepType;
  step_config: Record<string, unknown>;
  branches?: { yes: BuilderStep[]; no: BuilderStep[] };
}

export interface BuilderInitial {
  id?: string;
  /** The automation's updated_at when loaded or last saved here. */
  updated_at?: string;
  name: string;
  description: string;
  trigger_type: AutomationTriggerType;
  trigger_config: Record<string, unknown>;
  is_active: boolean;
  steps: BuilderStep[];
}

// ------------------------------------------------------------
// Step metadata — one source of truth for icon + label + border color
// ------------------------------------------------------------

interface StepMeta {
  label: string;
  icon: typeof Zap;
  /** Left-border accent color per spec. */
  border: string;
}

const STEP_META: Record<AutomationStepType, StepMeta> = {
  send_message: {
    label: 'send_message',
    icon: MessageSquare,
    border: 'border-s-primary',
  },
  send_buttons: {
    label: 'send_buttons',
    icon: MousePointerClick,
    border: 'border-s-primary',
  },
  send_list: { label: 'send_list', icon: List, border: 'border-s-primary' },
  send_template: {
    label: 'send_template',
    icon: FileText,
    border: 'border-s-primary',
  },
  set_chat_tag: {
    label: 'set_chat_tag',
    icon: Tag,
    border: 'border-s-primary',
  },
  assign_conversation: {
    label: 'assign_conversation',
    icon: UserCheck,
    border: 'border-s-primary',
  },
  update_contact_field: {
    label: 'update_contact_field',
    icon: PencilLine,
    border: 'border-s-primary',
  },
  create_deal: {
    label: 'create_deal',
    icon: Briefcase,
    border: 'border-s-primary',
  },
  wait: { label: 'wait', icon: Hourglass, border: 'border-s-border' },
  condition: {
    label: 'condition',
    icon: GitBranch,
    border: 'border-s-warning',
  },
  send_webhook: {
    label: 'send_webhook',
    icon: Webhook,
    border: 'border-s-primary',
  },
  close_conversation: {
    label: 'close_conversation',
    icon: CircleSlash,
    border: 'border-s-primary',
  },
  post_team_chat: {
    label: 'post_team_chat',
    icon: MessagesSquare,
    border: 'border-s-primary',
  },
};

/** The condition subjects engine.ts evaluates, in menu order. */
const CONDITION_SUBJECTS: string[] = [
  'chat_tag_presence',
  'contact_field',
  'message_content',
  'time_of_day',
];

const ADDABLE_STEPS: AutomationStepType[] = [
  'send_message',
  'send_buttons',
  'send_list',
  'send_template',
  'set_chat_tag',
  'assign_conversation',
  'update_contact_field',
  'create_deal',
  'wait',
  'condition',
  'send_webhook',
  'post_team_chat',
  'close_conversation',
];

const TRIGGER_OPTIONS: { value: AutomationTriggerType }[] = [
  { value: 'new_message_received' },
  { value: 'first_inbound_message' },
  { value: 'keyword_match' },
  { value: 'intent_match' },
  { value: 'interactive_reply' },
  { value: 'new_contact_created' },
  { value: 'conversation_assigned' },
  { value: 'chat_tag_set' },
  { value: 'time_based' },
];

function cid(): string {
  return (
    'c_' +
    (typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36))
  );
}

/** Undefined without a secure context: the API then makes the id. */
function newStepId(): string | undefined {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : undefined;
}

// The send_buttons / send_list step_config IS an InteractiveMessagePayload,
// but step_config is typed generically as Record<string, unknown>. These two
// helpers hold the single unavoidable structural cast in one place so a
// payload-shape change has one seam to update instead of four scattered
// `as unknown as` sites.
function toStepConfig(p: InteractiveMessagePayload): Record<string, unknown> {
  return p as unknown as Record<string, unknown>;
}
function asInteractive(
  cfg: Record<string, unknown>
): InteractiveMessagePayload {
  return cfg as unknown as InteractiveMessagePayload;
}

function blankConfig(type: AutomationStepType): Record<string, unknown> {
  switch (type) {
    case 'send_message':
      return { text: '' };
    case 'send_buttons':
      return toStepConfig(blankButtonsPayload());
    case 'send_list':
      return toStepConfig(blankListPayload());
    case 'send_template':
      return { template_name: '', language: 'en_US' };
    case 'set_chat_tag':
      return { chat_tag_id: '' };
    case 'assign_conversation':
      return { mode: 'round_robin' };
    case 'update_contact_field':
      return { field: 'name', value: '' };
    case 'create_deal':
      return { pipeline_id: '', stage_id: '', title: '', value: 0 };
    case 'wait':
      return { amount: 1, unit: 'hours' };
    case 'condition':
      return { subject: 'chat_tag_presence', operand: '', value: '' };
    case 'send_webhook':
      return { url: '', headers: {}, body_template: '' };
    case 'close_conversation':
      return {};
    case 'post_team_chat':
      return { channel_id: '', text: '' };
    default:
      return {};
  }
}

// ------------------------------------------------------------
// Account resources (members, templates, pipelines)
//
// Loaded once at the builder root and shared via context so the
// tag / agent / template pickers below can offer existing resources
// by name instead of asking the user to paste raw UUIDs. Every picker
// falls back to a raw input when its list is empty (fresh account or
// an older deployment), so an automation is always authorable.
// ------------------------------------------------------------

interface AutomationResources {
  members: AccountMember[];
  /** Every status: what may be picked depends on `templatesSendFrom`. */
  templates: MessageTemplate[];
  templatesSendFrom: TemplateSendsFrom;
  customFields: CustomField[];
  pipelines: PipelineOption[];
  stages: PipelineStageOption[];
  chatChannels: ChatChannelOption[];
  chatChannelsStatus: 'loading' | 'ready' | 'error';
}

/** A team or private chat channel the author can see (Post to team chat). */
interface ChatChannelOption {
  id: string;
  kind: string;
  name: string | null;
  /** A bank guest is a member (chat_channels_with_guests, migration 102):
   *  never offered, since the engine refuses it. */
  hasGuest: boolean;
}

interface PipelineOption {
  id: string;
  name: string;
}

interface PipelineStageOption {
  id: string;
  name: string;
  pipeline_id: string;
  position: number;
}

const ResourcesContext = createContext<AutomationResources>({
  members: [],
  templates: [],
  templatesSendFrom: 'unknown',
  customFields: [],
  pipelines: [],
  stages: [],
  chatChannels: [],
  chatChannelsStatus: 'loading',
});

function useResources(): AutomationResources {
  return useContext(ResourcesContext);
}

function ResourcesProvider({ children }: { children: ReactNode }) {
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const numbers = useAccountNumbers();
  // Undefined until it is read, or when it could not be.
  const [routedId, setRoutedId] = useState<string | null | undefined>();
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [pipelines, setPipelines] = useState<PipelineOption[]>([]);
  const [stages, setStages] = useState<PipelineStageOption[]>([]);
  const [chatChannels, setChatChannels] = useState<ChatChannelOption[]>([]);
  const [chatChannelsStatus, setChatChannelsStatus] =
    useState<AutomationResources['chatChannelsStatus']>('loading');
  const { accountId } = useAuth();

  // Channel rows are visible across every workspace a person belongs
  // to (migration 087), so the list is pinned to the active account:
  // the automation posts there. DMs and deal rooms are never offered,
  // nor a channel with a bank guest (the engine refuses it).
  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    void (async () => {
      const supabase = createClient();
      const { data, error } = await supabase
        .from('chat_channels')
        .select('id, kind, name')
        .eq('account_id', accountId)
        .in('kind', ['team', 'private'])
        .is('archived_at', null)
        .order('name');
      const rows = (data as Omit<ChatChannelOption, 'hasGuest'>[] | null) ?? [];
      const guests =
        error || rows.length === 0
          ? { data: [] as string[], error: null }
          : await supabase.rpc('chat_channels_with_guests', {
              p_channels: rows.map((c) => c.id),
            });
      if (cancelled) return;
      if (error || guests.error || !Array.isArray(guests.data)) {
        setChatChannels([]);
        setChatChannelsStatus('error');
        return;
      }
      const withGuests = new Set(guests.data as string[]);
      setChatChannels(
        rows.map((c) => ({ ...c, hasGuest: withGuests.has(c.id) }))
      );
      setChatChannelsStatus('ready');
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  useEffect(() => {
    let cancelled = false;
    const supabase = createClient();

    // Templates and custom fields come straight from the DB — RLS
    // scopes them to the caller's account. Templates of every status:
    // which can be sent depends on the number automations go out on
    // (`templateOptions`).
    void (async () => {
      const [templatesRes, routeRes, customFieldsRes, pipelinesRes, stagesRes] =
        await Promise.all([
          supabase.from('message_templates').select('*').order('name'),
          supabase
            .from('whatsapp_routes')
            .select('config_id')
            .eq('surface', 'automation')
            .maybeSingle(),
          supabase.from('custom_fields').select('*').order('field_name'),
          supabase.from('pipelines').select('id, name').order('name'),
          supabase
            .from('pipeline_stages')
            .select('id, name, pipeline_id, position')
            .order('position'),
        ]);
      if (cancelled) return;
      if (!routeRes.error) setRoutedId(routeRes.data?.config_id ?? null);
      setTemplates((templatesRes.data as MessageTemplate[] | null) ?? []);
      setCustomFields((customFieldsRes.data as CustomField[] | null) ?? []);
      setPipelines((pipelinesRes.data as PipelineOption[] | null) ?? []);
      setStages((stagesRes.data as PipelineStageOption[] | null) ?? []);
    })();

    // Members go through the API so we inherit its email-visibility
    // rules (agents/viewers don't see emails). Unreachable on older
    // deployments → pickers fall back to a raw agent-id input.
    void (async () => {
      try {
        const res = await fetch('/api/account/members', { cache: 'no-store' });
        if (!res.ok) return;
        const json = (await res.json()) as { members?: AccountMember[] };
        if (!cancelled) setMembers(staffOnly(json.members ?? []));
      } catch {
        // Members endpoint absent — caller falls back to raw input.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ResourcesContext.Provider
      value={{
        members,
        templates,
        templatesSendFrom: broadcastTemplateSendsFrom(numbers, routedId),
        customFields,
        pipelines,
        stages,
        chatChannels,
        chatChannelsStatus,
      }}
    >
      {children}
    </ResourcesContext.Provider>
  );
}

const SELECT_CLASS =
  'w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground focus:border-primary focus:outline-none';

/** Colour dot beside a chat tag picker. */
function ChatTagDot({ color }: { color: string | null | undefined }) {
  return (
    <span
      className="border-border h-3 w-3 shrink-0 rounded-full border"
      style={{ backgroundColor: color ? chatTagColor(color) : 'transparent' }}
      aria-hidden
    />
  );
}

/** Value of the "No tag" option: the step stores null for it. */
const NO_CHAT_TAG = '__none__';
/** Value of the step's "Keep current sub-tag" option: the key is omitted. */
const KEEP_SUB_TAG = '__keep__';

/** A main chat tag and, optionally, one of its sub-tags ("any" / none by
 *  default). `allowNone` marks the "Set chat tag" step: it adds "No tag"
 *  (then `mainId` is null), and its sub-tag choices are "Keep current"
 *  (`subId` undefined, the key left out of the config), "No sub-tag"
 *  (null) or a sub-tag. Saved ids that no longer exist stay
 *  selectable so editing an automation doesn't silently drop them. */
function ChatTagPairSelect({
  mainId,
  subId,
  allowNone = false,
  onChange,
  t,
}: {
  mainId: string | null;
  subId: string | null | undefined;
  allowNone?: boolean;
  onChange: (mainId: string | null, subId: string | null | undefined) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { tree } = useChatTags();
  const main = mainId ? tree.mains.find((m) => m.id === mainId) : undefined;
  const subs = main?.subs ?? [];
  const sub = subId ? subs.find((st) => st.id === subId) : undefined;
  const subTitle = main?.sub_tag_title?.trim() || t('chatTags.subFallback');
  // The step's select carries sentinels so "Keep" and "No" stay distinct.
  const subValue = allowNone
    ? subId === undefined
      ? KEEP_SUB_TAG
      : (subId ?? NO_CHAT_TAG)
    : (subId ?? '');
  return (
    <>
      <FieldBlock label={t('chatTags.label')}>
        <div className="flex items-center gap-2">
          <ChatTagDot color={main?.color} />
          <select
            value={mainId === null ? NO_CHAT_TAG : mainId}
            onChange={(e) =>
              onChange(
                e.target.value === NO_CHAT_TAG ? null : e.target.value,
                allowNone ? undefined : null
              )
            }
            className={SELECT_CLASS}
          >
            <option value="">{t('chatTags.select')}</option>
            {allowNone && (
              <option value={NO_CHAT_TAG}>{t('chatTags.none')}</option>
            )}
            {tree.mains.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
            {mainId && !main && (
              <option value={mainId}>
                {t('chatTags.unknown', { id: mainId })}
              </option>
            )}
          </select>
        </div>
      </FieldBlock>
      {mainId && (subs.length > 0 || subId) && (
        <FieldBlock label={t('chatTags.subLabel')}>
          <div className="flex items-center gap-2">
            <ChatTagDot color={sub?.color ?? main?.color} />
            <select
              value={subValue}
              onChange={(e) =>
                onChange(
                  mainId,
                  allowNone
                    ? e.target.value === KEEP_SUB_TAG
                      ? undefined
                      : e.target.value === NO_CHAT_TAG
                        ? null
                        : e.target.value
                    : e.target.value || null
                )
              }
              className={SELECT_CLASS}
            >
              {allowNone ? (
                <>
                  <option value={KEEP_SUB_TAG}>
                    {t('chatTags.keepSub', { title: subTitle })}
                  </option>
                  <option value={NO_CHAT_TAG}>
                    {t('chatTags.noSubNamed', { title: subTitle })}
                  </option>
                </>
              ) : (
                <option value="">{t('chatTags.anySub')}</option>
              )}
              {subs.map((st) => (
                <option key={st.id} value={st.id}>
                  {st.name}
                </option>
              ))}
              {subId && !sub && (
                <option value={subId}>
                  {t('chatTags.unknown', { id: subId })}
                </option>
              )}
            </select>
          </div>
          {allowNone && (
            <p className="text-muted-foreground mt-1 text-xs">
              {t('chatTags.keepSubHint', { title: subTitle })}
            </p>
          )}
        </FieldBlock>
      )}
    </>
  );
}

/** Any chat tag, main or sub (sub-tags read "Main › Sub"), storing its
 *  id — the "Has chat tag" condition matches either column. */
function ChatTagAnySelect({
  value,
  onChange,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { tree } = useChatTags();
  const selected = value ? tree.byId.get(value) : undefined;
  return (
    <div className="flex items-center gap-2">
      <ChatTagDot color={selected?.color} />
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={SELECT_CLASS}
      >
        <option value="">{t('chatTags.select')}</option>
        {tree.mains.map((m) => [
          <option key={m.id} value={m.id}>
            {m.name}
          </option>,
          ...m.subs.map((st) => (
            <option key={st.id} value={st.id}>
              {`${m.name} › ${st.name}`}
            </option>
          )),
        ])}
        {value && !selected && (
          <option value={value}>{t('chatTags.unknown', { id: value })}</option>
        )}
      </select>
    </div>
  );
}

/** Contact-field dropdown for "Update Contact Field": built-in columns plus
 *  any account custom fields (stored as `custom:<id>`). A saved custom field
 *  that's since been deleted is preserved as a labelled option so editing an
 *  existing automation doesn't silently drop it. */
function ConditionFieldSelect({
  value,
  onChange,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="">{t('fields.choose')}</option>
      {CONDITION_CONTACT_FIELDS.map((f) => (
        <option key={f} value={f}>
          {t(`fields.${f}`)}
        </option>
      ))}
      {value && !isConditionContactField(value) && (
        <option value={value}>{t('fields.unknown', { id: value })}</option>
      )}
    </select>
  );
}

function ContactFieldSelect({
  value,
  onChange,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { customFields } = useResources();
  const customValue = value.startsWith('custom:') ? value : '';
  const knownCustom =
    customValue && customFields.some((f) => `custom:${f.id}` === customValue);
  return (
    <select
      value={value || 'name'}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="name">{t('fields.name')}</option>
      <option value="email">{t('fields.email')}</option>
      <option value="company">{t('fields.company')}</option>
      {customFields.length > 0 && (
        <optgroup label={t('fields.customFields')}>
          {customFields.map((f) => (
            <option key={f.id} value={`custom:${f.id}`}>
              {f.field_name}
            </option>
          ))}
        </optgroup>
      )}
      {customValue && !knownCustom && (
        <option value={customValue}>
          {t('fields.unknown', { id: customValue })}
        </option>
      )}
    </select>
  );
}

/** Agent dropdown by name, storing the member's user_id. Falls back to
 *  a raw id input when the member list is unavailable. */
function AgentSelect({
  value,
  onChange,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { members } = useResources();
  if (members.length === 0) {
    return (
      <Input
        placeholder={t('agents.placeholder')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="text-foreground"
      />
    );
  }
  const selected = members.find((m) => m.user_id === value);
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="">{t('agents.select')}</option>
      {/* Deactivated members (migration 069) aren't offered, except
          the one this step already names. */}
      {members
        .filter((m) => !m.deactivated_at || m.user_id === value)
        .map((m) => (
          <option key={m.user_id} value={m.user_id}>
            {m.full_name || m.email || m.user_id}
          </option>
        ))}
      {value && !selected && (
        <option value={value}>{t('agents.unknown', { id: value })}</option>
      )}
    </select>
  );
}

/** Channel picker for Post to team chat. A saved channel that is no
 *  longer listed (archived, private to others, or joined by a bank
 *  guest) stays selected with the reason rather than being silently
 *  swapped. */
function TeamChatChannelSelect({
  value,
  onChange,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { chatChannels, chatChannelsStatus: status } = useResources();
  const selected = chatChannels.find((c) => c.id === value);
  const offered = chatChannels.filter((c) => !c.hasGuest);
  const savedLabel =
    status === 'loading'
      ? t('config.teamChat.loading')
      : status === 'error'
        ? t('config.teamChat.savedChannel')
        : selected
          ? t('config.teamChat.guestChannel', { name: selected.name ?? '' })
          : t('config.teamChat.unknownChannel');
  return (
    <>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={SELECT_CLASS}
      >
        <option value="">{t('config.teamChat.selectChannel')}</option>
        {offered.map((c) => (
          <option key={c.id} value={c.id}>
            {c.kind === 'private'
              ? t('config.teamChat.privateChannel', { name: c.name ?? '' })
              : `# ${c.name ?? ''}`}
          </option>
        ))}
        {value && !offered.some((c) => c.id === value) && (
          <option value={value}>{savedLabel}</option>
        )}
      </select>
      {status === 'loading' && (
        <p className="text-muted-foreground mt-1 text-xs">
          {t('config.teamChat.loading')}
        </p>
      )}
      {status === 'error' && (
        <p className="text-destructive mt-1 text-xs">
          {t('config.teamChat.loadFailed')}
        </p>
      )}
      {status === 'ready' && offered.length === 0 && (
        <p className="text-muted-foreground mt-1 text-xs">
          {t('config.teamChat.noChannels')}
        </p>
      )}
    </>
  );
}

/** Pipeline + stage picker for Create Deal. The automation stores ids because
 *  the engine writes directly to deals, but authors should choose by name. */
function DealPipelineFields({
  pipelineId,
  stageId,
  onChange,
  t,
}: {
  pipelineId: string;
  stageId: string;
  onChange: (patch: { pipeline_id: string; stage_id: string }) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { pipelines, stages } = useResources();

  if (pipelines.length === 0) {
    return (
      <>
        <FieldBlock label={t('pipelines.pipelineIdLabel')}>
          <Input
            value={pipelineId}
            onChange={(e) =>
              onChange({ pipeline_id: e.target.value, stage_id: stageId })
            }
            className="text-foreground"
          />
        </FieldBlock>
        <FieldBlock label={t('pipelines.stageIdLabel')}>
          <Input
            value={stageId}
            onChange={(e) =>
              onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
            }
            className="text-foreground"
          />
        </FieldBlock>
      </>
    );
  }

  const selectedPipeline = pipelines.find((p) => p.id === pipelineId);
  const stageOptions = stages.filter((s) => s.pipeline_id === pipelineId);
  const selectedStage = stageOptions.find((s) => s.id === stageId);

  return (
    <>
      <FieldBlock label={t('pipelines.pipelineLabel')}>
        <select
          value={pipelineId}
          onChange={(e) => {
            const nextPipelineId = e.target.value;
            const firstStage = stages.find(
              (s) => s.pipeline_id === nextPipelineId
            );
            onChange({
              pipeline_id: nextPipelineId,
              stage_id: firstStage?.id ?? '',
            });
          }}
          className={SELECT_CLASS}
        >
          <option value="">{t('pipelines.selectPipeline')}</option>
          {pipelines.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          {pipelineId && !selectedPipeline && (
            <option value={pipelineId}>
              {t('pipelines.unknownPipeline', { id: pipelineId })}
            </option>
          )}
        </select>
      </FieldBlock>
      <FieldBlock label={t('pipelines.stageLabel')}>
        <select
          value={stageId}
          onChange={(e) =>
            onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
          }
          className={SELECT_CLASS}
          disabled={!pipelineId || stageOptions.length === 0}
        >
          <option value="">
            {pipelineId
              ? t('pipelines.selectStage')
              : t('pipelines.selectPipelineFirst')}
          </option>
          {stageOptions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
          {stageId && pipelineId && !selectedStage && (
            <option value={stageId}>
              {t('pipelines.unknownStage', { id: stageId })}
            </option>
          )}
        </select>
      </FieldBlock>
    </>
  );
}

/** One input per placeholder of the picked template, and the filled text. */
function TemplateValueFields({
  template,
  values,
  onValues,
  t,
}: {
  template: MessageTemplate;
  values: TemplateStepValues;
  onValues: (patch: TemplateStepValues) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const keys = extractVariableKeys(template.body_text);
  const header = headerTakesValue(template);
  if (keys.length === 0 && !header) return null;
  const { params, headerText } = resolveTemplateValues(template, values);
  // What the preview shows, whatever keys the step was saved under.
  const current = valuesByPlaceholder(template, values);
  // An empty value stays as its placeholder in the preview.
  const filled = (text: string, list: string[]) =>
    renderTemplateBody(text, list.map((v) => v || undefined) as string[]);
  return (
    <>
      {header && (
        <FieldBlock label={t('templates.headerValue')}>
          <Input
            value={values.header_text ?? ''}
            onChange={(e) => onValues({ header_text: e.target.value })}
            className="text-foreground"
          />
        </FieldBlock>
      )}
      {keys.map((key) => (
        <FieldBlock
          key={key}
          label={t('templates.value', { name: `{{${key}}}` })}
        >
          <Input
            value={current[key]}
            onChange={(e) =>
              onValues({ variables: { ...current, [key]: e.target.value } })
            }
            className="text-foreground"
          />
        </FieldBlock>
      ))}
      <p className="text-muted-foreground text-xs">
        {t.raw('templates.valuesHint')}
      </p>
      <div
        dir="auto"
        className="bg-card-2 text-foreground rounded-md px-3 py-2 text-sm whitespace-pre-wrap"
      >
        {header && (
          <p className="font-medium">
            {filled(
              template.header_content ?? '',
              headerText ? [headerText] : []
            )}
          </p>
        )}
        {filled(template.body_text, params)}
      </div>
    </>
  );
}

/** Template dropdown by name + language, storing both template_name and
 *  language. One that the number automations send from cannot send is
 *  shown disabled, with the reason. Falls back to manual name + language
 *  inputs when there is no template at all. */
function SendTemplateFields({
  templateName,
  language,
  values,
  onChange,
  onValues,
  t,
}: {
  templateName: string;
  language: string;
  values: TemplateStepValues;
  onChange: (patch: { template_name: string; language: string }) => void;
  onValues: (patch: TemplateStepValues) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const { templates, templatesSendFrom } = useResources();
  const tPicker = useTranslations('Inbox.templatePicker');
  const options = useMemo(
    () => templateOptions(templates, templatesSendFrom),
    [templates, templatesSendFrom]
  );

  if (templates.length === 0) {
    return (
      <>
        <FieldBlock label={t('templates.templateNameLabel')}>
          <Input
            value={templateName}
            onChange={(e) =>
              onChange({ template_name: e.target.value, language })
            }
            className="text-foreground"
          />
        </FieldBlock>
        <FieldBlock label={t('templates.languageLabel')}>
          <Input
            value={language}
            onChange={(e) =>
              onChange({
                template_name: templateName,
                language: e.target.value,
              })
            }
            className="text-foreground"
          />
        </FieldBlock>
      </>
    );
  }

  // Encode name + language in the option value so two templates that
  // share a name across languages stay distinct.
  const toValue = (name: string, lang: string) => `${name}::${lang}`;
  const current = templateName ? toValue(templateName, language) : '';
  const picked = options.find(
    ({ template }) =>
      toValue(template.name, template.language ?? 'en_US') === current
  );

  return (
    <>
      <FieldBlock label={t('templates.templateLabel')}>
        <select
          value={current}
          onChange={(e) => {
            const [name, lang] = e.target.value.split('::');
            onChange({ template_name: name ?? '', language: lang ?? '' });
          }}
          className={SELECT_CLASS}
        >
          <option value="">{t('templates.select')}</option>
          {options.map(({ template, reason }) => {
            const lang = template.language ?? 'en_US';
            return (
              <option
                key={template.id}
                value={toValue(template.name, lang)}
                disabled={reason !== null}
              >
                {template.name} ({lang})
                {reason && ` · ${tPicker(`blocked.${reason}`)}`}
              </option>
            );
          })}
          {current && !picked && (
            <option value={current}>
              {t('templates.unknown', {
                name: templateName,
                lang: language || t('templates.unknownLang'),
              })}
            </option>
          )}
        </select>
      </FieldBlock>
      {picked?.reason && (
        <p className="text-warning text-xs">
          {tPicker(`blocked.${picked.reason}`)}
        </p>
      )}
      {picked && (
        <TemplateValueFields
          template={picked.template}
          values={values}
          onValues={onValues}
          t={t}
        />
      )}
    </>
  );
}

// ------------------------------------------------------------
// Main builder component
// ------------------------------------------------------------

export function AutomationBuilder({ initial }: { initial: BuilderInitial }) {
  const router = useRouter();
  const t = useTranslations('Automations.builder');
  const isEditing = !!initial.id;
  const [state, setState] = useState<BuilderInitial>(initial);
  const [saving, setSaving] = useState(false);
  // Set once a create answered: `saving` clears while the route to the
  // new automation is still loading, and a second Save would make a twin.
  const createdRef = useRef(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  function patchTop<K extends keyof BuilderInitial>(
    key: K,
    value: BuilderInitial[K]
  ) {
    setState((s) => ({ ...s, [key]: value }));
  }

  // --- Step tree mutations (immutable) ---

  function updateStep(
    path: StepPath,
    updater: (s: BuilderStep) => BuilderStep
  ) {
    setState((s) => ({ ...s, steps: mapAtPath(s.steps, path, updater) }));
  }

  function addStepAt(
    parent: ParentScope,
    index: number,
    type: AutomationStepType
  ) {
    const node: BuilderStep = {
      cid: cid(),
      id: newStepId(),
      step_type: type,
      step_config: blankConfig(type),
      branches: type === 'condition' ? { yes: [], no: [] } : undefined,
    };
    setState((s) => ({ ...s, steps: insertAt(s.steps, parent, index, node) }));
    setExpandedId(node.cid);
  }

  function deleteStepAt(path: StepPath) {
    setState((s) => ({ ...s, steps: removeAt(s.steps, path) }));
  }

  function moveStepAt(path: StepPath, direction: -1 | 1) {
    setState((s) => ({ ...s, steps: moveAt(s.steps, path, direction) }));
  }

  async function save() {
    if (createdRef.current) return;
    setSaving(true);
    try {
      const payload = {
        name: state.name || 'Untitled automation',
        description: state.description || null,
        trigger_type: state.trigger_type,
        trigger_config: state.trigger_config,
        is_active: state.is_active,
        steps: toApiSteps(state.steps),
        updated_at: state.updated_at,
      };

      const res = isEditing
        ? await fetch(
            `/api/automations/${encodeURIComponent(String(initial.id))}`,
            {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            }
          )
        : await fetch(`/api/automations`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });

      const body = await res.json().catch(() => ({}));
      if (res.status === 409) {
        toast.error(t('toasts.changedElsewhere'));
        return;
      }
      if (!res.ok) {
        // If the server blocked activation with validation issues,
        // surface the first concrete problem so the user can fix it
        // without opening DevTools for the full array.
        const firstIssue:
          { path?: string; message?: string; code?: string } | undefined =
          body?.issues?.[0];
        if (firstIssue?.code === 'too_many_steps') {
          toast.error(t('toasts.tooManySteps', { max: MAX_RUN_STEPS }));
        } else if (firstIssue?.code === 'too_many_webhooks') {
          toast.error(t('toasts.tooManyWebhooks', { max: MAX_RUN_WEBHOOKS }));
        } else if (firstIssue?.code === 'schedule_more_than_daily') {
          toast.error(t('toasts.scheduleOncePerDay'));
        } else if (firstIssue?.message) {
          toast.error(firstIssue.message, {
            description: firstIssue.path ? `at ${firstIssue.path}` : undefined,
          });
        } else {
          toast.error(body?.error ?? t('toasts.saveFailed'));
        }
        return;
      }
      toast.success(isEditing ? t('toasts.saved') : t('toasts.created'));
      if (typeof body?.updated_at === 'string')
        patchTop('updated_at', body.updated_at);
      if (!isEditing && body?.automation?.id) {
        createdRef.current = true;
        router.replace(`/automations/${body.automation.id}/edit`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="bg-background fixed inset-0 flex flex-col">
      {/* Top bar. At sub-sm widths the "Active" label is hidden and the
          switch moves to the right of the save button, so the name input
          gets maximum width. */}
      <header className="border-border bg-card/80 flex flex-shrink-0 items-center gap-2 border-b px-3 py-3 sm:gap-3 sm:px-4">
        <button
          type="button"
          onClick={() => router.push('/automations')}
          className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md transition-colors"
          aria-label={t('backToAutomations')}
        >
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
        </button>
        <input
          value={state.name}
          onChange={(e) => patchTop('name', e.target.value)}
          placeholder={t('untitled')}
          className="text-foreground placeholder:text-muted-foreground focus:bg-muted min-w-0 flex-1 rounded-md bg-transparent px-2 py-1 text-sm font-semibold focus:outline-none sm:text-base"
        />
        <div className="text-muted-foreground flex items-center gap-2 text-xs">
          <span className="hidden sm:inline">{t('active')}</span>
          <Switch
            checked={state.is_active}
            onCheckedChange={(v) => patchTop('is_active', !!v)}
            aria-label={t('activeAria')}
          />
        </div>
        <Button
          onClick={save}
          disabled={saving}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {isEditing ? t('save') : t('saveDraft')}
        </Button>
      </header>

      {/* Canvas */}
      <div className="relative flex-1 overflow-y-auto">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle,var(--border)_1px,transparent_1px)] [background-size:20px_20px]" />
        <div className="relative mx-auto flex max-w-2xl flex-col items-center gap-0 px-4 py-10">
          <ResourcesProvider>
            <TriggerCard
              type={state.trigger_type}
              config={state.trigger_config}
              onTypeChange={(tVal) => {
                patchTop('trigger_type', tVal);
                // A schedule trigger opens on its first preset, so the
                // picker shows what is actually stored.
                if (
                  tVal === 'time_based' &&
                  !String(state.trigger_config.schedule ?? '').trim()
                ) {
                  patchTop('trigger_config', {
                    ...state.trigger_config,
                    schedule: DEFAULT_SCHEDULE,
                  });
                }
              }}
              onConfigChange={(c) => patchTop('trigger_config', c)}
              t={t}
            />
            <StepList
              steps={state.steps}
              basePath={[]}
              scope={{ kind: 'root' }}
              expandedId={expandedId}
              setExpandedId={setExpandedId}
              updateStep={updateStep}
              addStepAt={addStepAt}
              deleteStepAt={deleteStepAt}
              moveStepAt={moveStepAt}
            />
          </ResourcesProvider>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------
// Trigger card
// ------------------------------------------------------------

function TriggerCard({
  type,
  config,
  onTypeChange,
  onConfigChange,
  t,
}: {
  type: AutomationTriggerType;
  config: Record<string, unknown>;
  onTypeChange: (t: AutomationTriggerType) => void;
  onConfigChange: (c: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const [open, setOpen] = useState(false);
  // intent_match's wording lives in the MeaningTriggers namespace with
  // the rest of the meaning-trigger form.
  const tm = useTranslations('MeaningTriggers');
  const label = (v: AutomationTriggerType) =>
    v === 'intent_match' ? tm('triggerLabel') : t(`triggers.${v}.label`);
  return (
    // Card width: full on mobile, fixed 320px on sm+. The canvas wrapper
    // (max-w-2xl + px-4) keeps this tidy on tablet/desktop.
    <div className="z-10 w-full max-w-[320px] sm:w-80">
      <div className="border-border bg-card rounded-lg border border-s-4 border-s-blue-500 shadow-lg">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-3 px-4 py-3 text-start"
        >
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-blue-500/10 text-blue-600 dark:text-blue-400">
            <Zap className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-xs tracking-wide text-blue-700 uppercase dark:text-blue-300">
              {t('trigger')}
            </div>
            <div className="text-foreground truncate text-sm font-medium">
              {label(type)}
            </div>
          </div>
          <ChevronDown
            className={cn(
              'text-muted-foreground h-4 w-4 transition-transform',
              open && 'rotate-180'
            )}
          />
        </button>
        {open && (
          <div className="border-border space-y-3 border-t px-4 py-3">
            <div>
              <label className="text-muted-foreground mb-1 block text-xs font-medium">
                {t('triggerType')}
              </label>
              <select
                value={type}
                onChange={(e) =>
                  onTypeChange(e.target.value as AutomationTriggerType)
                }
                className="border-border bg-card dark:bg-muted text-foreground focus:border-primary w-full rounded-md border px-2 py-1.5 text-sm focus:outline-none"
              >
                {TRIGGER_OPTIONS.map((o) => (
                  <option
                    key={o.value}
                    value={o.value}
                    disabled={!triggerRuns(o.value)}
                  >
                    {triggerRuns(o.value)
                      ? label(o.value)
                      : t('triggerNotAvailable', { trigger: label(o.value) })}
                  </option>
                ))}
              </select>
              <p className="text-muted-foreground mt-1 text-xs">
                {t('triggerNotAvailableWhy')}
              </p>
              {!triggerRuns(type) && (
                <p className="text-warning mt-1 text-xs font-medium">
                  {t('triggerNotRunning')}
                </p>
              )}
              <p className="text-muted-foreground mt-1 text-xs">
                {type === 'intent_match'
                  ? tm('triggerHint')
                  : t(`triggers.${type}.hint`)}
              </p>
            </div>
            {type === 'intent_match' && (
              <MeaningTriggerFields config={config} onChange={onConfigChange} />
            )}
            {type === 'keyword_match' && (
              <KeywordMatchConfig
                config={config as unknown as KeywordMatchTriggerConfig}
                onChange={onConfigChange}
                t={t}
              />
            )}
            {type === 'interactive_reply' && (
              <InteractiveReplyConfig
                config={config}
                onChange={onConfigChange}
                t={t}
              />
            )}
            {type === 'chat_tag_set' && (
              <ChatTagPairSelect
                mainId={(config.chat_tag_id as string) ?? ''}
                subId={(config.chat_sub_tag_id as string | null) ?? null}
                onChange={(mainId, subId) =>
                  onConfigChange({
                    ...config,
                    chat_tag_id: mainId,
                    chat_sub_tag_id: subId,
                  })
                }
                t={t}
              />
            )}
            {type === 'time_based' && (
              <>
                <ScheduleField
                  value={(config.schedule as string) ?? ''}
                  onChange={(schedule) =>
                    onConfigChange({ ...config, schedule })
                  }
                />
                <FieldBlock label={t('scheduleAudience')}>
                  <ChatTagPairSelect
                    mainId={(config.chat_tag_id as string) ?? ''}
                    subId={(config.chat_sub_tag_id as string | null) ?? null}
                    onChange={(mainId, subId) =>
                      onConfigChange({
                        ...config,
                        chat_tag_id: mainId,
                        chat_sub_tag_id: subId,
                      })
                    }
                    t={t}
                  />
                </FieldBlock>
                <p className="text-muted-foreground text-xs">
                  {t('scheduleRunsHint')}
                </p>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A time-based trigger's schedule as presets (every day / weekdays at a
 * time; no hourly one, since a schedule runs at most once a day) over the same cron string the trigger has always
 * stored; anything else stays editable as raw cron under "Custom".
 * The mode is local state so choosing Custom over a preset-shaped
 * value does not snap back to the preset.
 */
function ScheduleField({
  value,
  onChange,
}: {
  value: string;
  onChange: (schedule: string) => void;
}) {
  const t = useTranslations('Automations.builder');
  const parsed = parseSchedule(value);
  const [mode, setMode] = useState<ScheduleMode>(parsed.mode);
  const time = parsed.time ?? DEFAULT_SCHEDULE_TIME;

  function pickMode(next: ScheduleMode) {
    setMode(next);
    // Custom keeps whatever is stored, ready to edit as text.
    if (next !== 'custom') onChange(buildSchedule(next, time));
  }

  return (
    <div>
      <FieldBlock label={t('schedule')}>
        <Select
          value={mode}
          onValueChange={(v) => v && pickMode(v as ScheduleMode)}
        >
          <SelectTrigger className="w-full" aria-label={t('schedule')}>
            <SelectValue>{t(`scheduleModes.${mode}`)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {SCHEDULE_MODES.map((m) => (
              <SelectItem key={m} value={m}>
                {t(`scheduleModes.${m}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FieldBlock>
      {(mode === 'daily' || mode === 'weekdays') && (
        <FieldBlock label={t('scheduleAt')}>
          <TimePicker
            value={time}
            onChange={(v) => onChange(buildSchedule(mode, v))}
            hourLabel={t('timeHour')}
            minuteLabel={t('timeMinute')}
          />
        </FieldBlock>
      )}
      {mode === 'custom' && (
        <FieldBlock label={t('scheduleCustomLabel')}>
          <Input
            placeholder="0 9 * * 1-5"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="text-foreground font-mono"
          />
          <p className="text-muted-foreground mt-1 text-xs">
            {t('scheduleHint')}
          </p>
        </FieldBlock>
      )}
    </div>
  );
}

/** A condition's "HH:mm-HH:mm" window as two time pickers. */
function TimeRangeField({
  value,
  onChange,
}: {
  value: string;
  onChange: (operand: string) => void;
}) {
  const t = useTranslations('Automations.builder');
  const parsed = parseTimeRange(value);
  const range = parsed ?? DEFAULT_TIME_RANGE;
  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <FieldBlock label={t('config.timeFrom')}>
          <TimePicker
            value={range.from}
            onChange={(from) => onChange(formatTimeRange({ ...range, from }))}
            hourLabel={t('timeHour')}
            minuteLabel={t('timeMinute')}
          />
        </FieldBlock>
        <FieldBlock label={t('config.timeUntil')}>
          <TimePicker
            value={range.to}
            onChange={(to) => onChange(formatTimeRange({ ...range, to }))}
            hourLabel={t('timeHour')}
            minuteLabel={t('timeMinute')}
          />
        </FieldBlock>
      </div>
      {!parsed && value.trim() && (
        <p className="text-warning mt-1 text-xs">
          {t('config.timeRangeInvalid', { value })}
        </p>
      )}
      <p className="text-muted-foreground mt-1 text-xs">
        {t('config.timeRangeHint')}
      </p>
    </div>
  );
}

function KeywordMatchConfig({
  config,
  onChange,
  t,
}: {
  config: KeywordMatchTriggerConfig;
  onChange: (c: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const keywords = config?.keywords ?? [];
  // Keep a local draft string so the comma and trailing space aren't
  // stripped on every keystroke (which made multi-word, comma-separated
  // entry like "SEO, search engine optimization" impossible to type).
  // We only parse into the keywords array on blur, then re-display the
  // cleaned, rejoined form. Seeded once on mount; this component remounts
  // when the trigger type changes, so the seed stays in sync.
  const [draft, setDraft] = useState(keywords.join(', '));

  // Persist the default the <select> displays. The dropdown falls back to
  // "contains" for display, but leaving it untouched would otherwise omit
  // match_type from the saved config — and activation validation then
  // rejected it (trigger.match_type). Seed once on mount; the component
  // remounts when the trigger type changes, matching the keywords draft.
  useEffect(() => {
    if (config?.match_type == null) {
      onChange({ ...config, match_type: 'contains' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function commit() {
    const parsed = draft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    setDraft(parsed.join(', '));
    onChange({ ...config, keywords: parsed });
  }

  return (
    <div className="space-y-2">
      <div>
        <label className="text-muted-foreground mb-1 block text-xs font-medium">
          {t('keywords')}
        </label>
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
            }
          }}
          placeholder={t('keywordsHint')}
          className="text-foreground"
        />
      </div>
      <div>
        <label className="text-muted-foreground mb-1 block text-xs font-medium">
          {t('config.matchType')}
        </label>
        <select
          value={config?.match_type ?? 'contains'}
          onChange={(e) =>
            onChange({
              ...config,
              match_type: e.target.value as 'exact' | 'contains' | 'word',
            })
          }
          className="border-border bg-card dark:bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm focus:outline-none"
        >
          <option value="contains">{t('config.matchContains')}</option>
          <option value="word">{t('config.matchWord')}</option>
          <option value="exact">{t('config.matchExact')}</option>
        </select>
        {/* Only worth explaining for `word` — "contains" and "exact" read
            for themselves, and this is the one that changes which messages
            fire an automation in a way that isn't obvious. */}
        {config?.match_type === 'word' && (
          <p className="text-muted-foreground mt-1 text-xs">
            {t('config.matchWordHint')}
          </p>
        )}
      </div>
    </div>
  );
}

function InteractiveReplyConfig({
  config,
  onChange,
  t,
}: {
  config: Record<string, unknown>;
  onChange: (c: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const ids = (config?.reply_ids as string[] | undefined) ?? [];
  // Same local-draft-then-commit pattern as KeywordMatchConfig so
  // commas + spaces survive keystrokes.
  const [draft, setDraft] = useState(ids.join(', '));

  function commit() {
    const parsed = draft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    setDraft(parsed.join(', '));
    onChange({ ...config, reply_ids: parsed });
  }

  return (
    <div>
      <label className="text-muted-foreground mb-1 block text-xs font-medium">
        {t('replyIds')}
      </label>
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          }
        }}
        placeholder={t('replyIdsHint')}
        className="text-foreground font-mono"
      />
      <p className="text-muted-foreground mt-1 text-xs">{t('replyIdsHelp')}</p>
    </div>
  );
}

// ------------------------------------------------------------
// Step list + card + connectors
// ------------------------------------------------------------

interface StepListProps {
  steps: BuilderStep[];
  /**
   * Path of the step that owns this list — `[]` for the root canvas,
   * the condition's own path for a branch column. Combined with
   * `scope` by `childPath` to address each child.
   */
  basePath: StepPath;
  /** Which bucket this list reads and writes. */
  scope: ParentScope;
  expandedId: string | null;
  setExpandedId: (id: string | null) => void;
  updateStep: (
    path: StepPath,
    updater: (s: BuilderStep) => BuilderStep
  ) => void;
  addStepAt: (
    parent: ParentScope,
    index: number,
    type: AutomationStepType
  ) => void;
  deleteStepAt: (path: StepPath) => void;
  moveStepAt: (path: StepPath, direction: -1 | 1) => void;
}

function StepList(props: StepListProps) {
  const { steps, basePath, scope, ...rest } = props;

  return (
    <div className="flex w-full flex-col items-center">
      <AddButton onPick={(t) => props.addStepAt(scope, 0, t)} />
      {steps.map((step, idx) => (
        <StepRenderer
          key={step.cid}
          step={step}
          index={idx}
          total={steps.length}
          basePath={basePath}
          scope={scope}
          {...rest}
        />
      ))}
    </div>
  );
}

function StepRenderer({
  step,
  index,
  total,
  scope,
  basePath,
  ...props
}: {
  step: BuilderStep;
  index: number;
  total: number;
  scope: ParentScope;
  basePath: StepPath;
} & Omit<StepListProps, 'steps' | 'basePath' | 'scope'>) {
  const t = useTranslations('Automations.builder');
  const path = childPath(basePath, scope, index);
  // A stored automation may still carry a retired contact-tag step
  // (the engine skips it); show its raw type rather than crash.
  const meta: StepMeta | undefined = STEP_META[step.step_type];
  const Icon = meta?.icon ?? CircleSlash;
  const expanded = props.expandedId === step.cid;
  const isCondition = step.step_type === 'condition';
  const nested = basePath.length > 0;
  // Card widths on mobile fill the full canvas column (max-w-2xl px-4
  // still keeps them reasonable). On sm+ fixed widths come back so the
  // flow visual stays recognisable — but only at the top level: a
  // branch column is a fraction of its condition's width, so a 320px
  // card inside one overflowed its own column and dragged the editor's
  // controls out of reach (issue #474). Nested cards fill the column
  // they were given instead.
  //
  // A condition is wider than a plain step because it has to hold two
  // branch columns side by side; 600px (the canvas is max-w-2xl, i.e.
  // 640px of content) leaves each branch ~294px — near enough to the
  // 320px a step gets at the top level for the same editors to fit.
  const width = nested
    ? 'w-full'
    : isCondition
      ? 'w-full max-w-[600px] sm:w-[600px]'
      : 'w-full max-w-[320px] sm:w-80';

  return (
    <>
      <div className={cn('z-10 flex min-w-0 flex-col', width)}>
        <div
          className={cn(
            'border-border bg-card rounded-lg border border-s-4 shadow-lg',
            meta?.border ?? 'border-s-border'
          )}
        >
          <button
            type="button"
            onClick={() => props.setExpandedId(expanded ? null : step.cid)}
            className="flex w-full items-center gap-3 px-4 py-3 text-start"
          >
            <GripVertical
              className="text-muted-foreground h-4 w-4 flex-shrink-0"
              aria-hidden
            />
            <div className="bg-muted text-muted-foreground flex h-8 w-8 items-center justify-center rounded-md">
              <Icon className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-muted-foreground text-xs tracking-wide uppercase">
                {isCondition
                  ? 'Condition'
                  : step.step_type === 'wait'
                    ? 'Wait'
                    : 'Action'}
              </div>
              <div className="text-foreground truncate text-sm font-medium">
                {meta ? t(`steps.${meta.label}`) : step.step_type}
              </div>
              <div className="text-muted-foreground truncate text-xs">
                {previewFor(step)}
              </div>
            </div>
            <ChevronDown
              className={cn(
                'text-muted-foreground h-4 w-4 transition-transform',
                expanded && 'rotate-180'
              )}
            />
          </button>
          {expanded && (
            <div className="border-border border-t px-4 py-3">
              <StepEditor
                step={step}
                onChange={(next) => props.updateStep(path, () => next)}
              />
              <div className="border-border mt-3 flex items-center justify-between gap-2 border-t pt-3">
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === 0}
                    aria-label={t('moveUp')}
                    onClick={() => props.moveStepAt(path, -1)}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === total - 1}
                    aria-label={t('moveDown')}
                    onClick={() => props.moveStepAt(path, 1)}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                </div>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => props.deleteStepAt(path)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {t('delete')}
                </Button>
              </div>
            </div>
          )}
        </div>

        {isCondition && (
          <ConditionBranches step={step} path={path} {...props} />
        )}
      </div>

      {/* A condition branches into Yes/No (rendered above by
          ConditionBranches), so it has no linear "continue" path — adding
          the trailing connector here would produce a spurious third output. */}
      {!isCondition && (
        <AddButton onPick={(t) => props.addStepAt(scope, index + 1, t)} />
      )}
    </>
  );
}

function ConditionBranches({
  step,
  path,
  ...props
}: {
  step: BuilderStep;
  /** The condition's OWN path. Children hang off it, one marker each. */
  path: StepPath;
} & Omit<StepListProps, 'steps' | 'basePath' | 'scope'>) {
  const t = useTranslations('Automations.builder');
  const yes = step.branches?.yes ?? [];
  const no = step.branches?.no ?? [];
  return (
    // Stack Yes/No vertically until THIS CARD is wide enough for two
    // columns. A viewport breakpoint can't tell: a condition nested in
    // a branch is a fraction of the screen, and `sm:grid-cols-2` split
    // it anyway, leaving two columns too narrow to render a step in.
    <div className="@container mt-3 w-full">
      <div className="grid grid-cols-1 gap-3 @sm:grid-cols-2">
        <BranchColumn label={t('branches.yes')} color="text-primary">
          <StepList
            {...props}
            steps={yes}
            basePath={path}
            scope={{ kind: 'branch', parentCid: step.cid, branch: 'yes' }}
          />
        </BranchColumn>
        <BranchColumn
          label={t('branches.no')}
          color="text-rose-600 dark:text-rose-400"
        >
          <StepList
            {...props}
            steps={no}
            basePath={path}
            scope={{ kind: 'branch', parentCid: step.cid, branch: 'no' }}
          />
        </BranchColumn>
      </div>
    </div>
  );
}

function BranchColumn({
  label,
  color,
  children,
}: {
  label: string;
  color: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col items-center">
      <div className={cn('mb-2 text-xs font-semibold uppercase', color)}>
        {label}
      </div>
      {children}
    </div>
  );
}

function AddButton({ onPick }: { onPick: (t: AutomationStepType) => void }) {
  const t = useTranslations('Automations.builder');
  return (
    <div className="relative flex flex-col items-center">
      <div className="bg-border h-4 w-[2px]" aria-hidden />
      <DropdownMenu>
        <DropdownMenuTrigger
          className="border-border bg-background text-muted-foreground hover:border-primary hover:bg-primary/10 hover:text-primary data-[popup-open]:border-primary data-[popup-open]:bg-primary/20 data-[popup-open]:text-primary flex h-8 w-8 items-center justify-center rounded-full border-2 border-dashed transition-colors"
          aria-label={t('addStep')}
        >
          <Plus className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="border-border bg-popover max-h-80 min-w-56 overflow-y-auto"
        >
          {ADDABLE_STEPS.map((tp) => {
            const Icon = STEP_META[tp].icon;
            return (
              <DropdownMenuItem key={tp} onClick={() => onPick(tp)}>
                <Icon className="h-4 w-4" />
                {t(`steps.${STEP_META[tp].label}`)}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="bg-border h-4 w-[2px]" aria-hidden />
    </div>
  );
}

// ------------------------------------------------------------
// Per-step config editor
// ------------------------------------------------------------

function StepEditor({
  step,
  onChange,
}: {
  step: BuilderStep;
  onChange: (s: BuilderStep) => void;
}) {
  const t = useTranslations('Automations.builder');
  const cfg = step.step_config;
  const set = (patch: Record<string, unknown>) =>
    onChange({ ...step, step_config: { ...cfg, ...patch } });

  switch (step.step_type) {
    case 'send_message':
      return (
        <FieldBlock label={t('config.messageText')}>
          <Textarea
            value={(cfg.text as string) ?? ''}
            onChange={(e) => set({ text: e.target.value })}
            placeholder={t('config.placeholderMessageText')}
            className="text-foreground min-h-24"
          />
        </FieldBlock>
      );
    case 'send_buttons':
    case 'send_list':
      // The whole step_config IS the interactive payload; the shared
      // builder edits it in place (and enforces Meta's limits + preview).
      return (
        <InteractiveBuilder
          value={asInteractive(cfg)}
          onChange={(payload) =>
            onChange({ ...step, step_config: toStepConfig(payload) })
          }
        />
      );
    case 'send_template':
      return (
        <SendTemplateFields
          templateName={(cfg.template_name as string) ?? ''}
          language={(cfg.language as string) ?? ''}
          values={cfg as TemplateStepValues}
          // Another template's values say nothing about this one.
          onChange={(patch) =>
            set({ ...patch, variables: undefined, header_text: undefined })
          }
          onValues={(patch) => set({ ...patch })}
          t={t}
        />
      );
    case 'set_chat_tag':
      return (
        <ChatTagPairSelect
          mainId={
            cfg.chat_tag_id === null
              ? null
              : ((cfg.chat_tag_id as string) ?? '')
          }
          subId={
            'chat_sub_tag_id' in cfg
              ? ((cfg.chat_sub_tag_id as string | null) ?? null)
              : undefined
          }
          allowNone
          onChange={(mainId, subId) =>
            onChange({
              ...step,
              step_config: {
                // Left out (not null) for "Keep current".
                chat_tag_id: mainId,
                ...(subId === undefined ? {} : { chat_sub_tag_id: subId }),
              },
            })
          }
          t={t}
        />
      );
    case 'assign_conversation':
      return (
        <>
          <FieldBlock label={t('config.modeLabel')}>
            <select
              value={(cfg.mode as string) ?? 'round_robin'}
              onChange={(e) => set({ mode: e.target.value })}
              className="border-border bg-card dark:bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="round_robin">
                {t('config.modes.round_robin')}
              </option>
              <option value="specific">{t('config.modes.specific')}</option>
            </select>
          </FieldBlock>
          {cfg.mode === 'specific' && (
            <FieldBlock label={t('config.agentLabel')}>
              <AgentSelect
                value={(cfg.agent_id as string) ?? ''}
                onChange={(v) => set({ agent_id: v })}
                t={t}
              />
            </FieldBlock>
          )}
          {cfg.mode !== 'specific' && (
            <RoundRobinFields
              enabled={cfg.enabled !== false}
              people={
                Array.isArray(cfg.people)
                  ? (cfg.people as unknown[]).filter(
                      (p): p is string => typeof p === 'string' && p !== ''
                    )
                  : []
              }
              onChange={(patch) => set(patch)}
            />
          )}
        </>
      );
    case 'update_contact_field':
      return (
        <>
          <FieldBlock label={t('config.fieldLabel')}>
            <ContactFieldSelect
              value={(cfg.field as string) ?? 'name'}
              onChange={(v) => set({ field: v })}
              t={t}
            />
          </FieldBlock>
          <FieldBlock label={t('config.valueLabel')}>
            <Input
              value={(cfg.value as string) ?? ''}
              onChange={(e) => set({ value: e.target.value })}
              placeholder={t.raw('config.placeholderValue')}
              className="text-foreground"
            />
          </FieldBlock>
        </>
      );
    case 'create_deal':
      return (
        <>
          <DealPipelineFields
            pipelineId={(cfg.pipeline_id as string) ?? ''}
            stageId={(cfg.stage_id as string) ?? ''}
            onChange={(patch) => set(patch)}
            t={t}
          />
          <FieldBlock label={t('config.titleLabel')}>
            <Input
              value={(cfg.title as string) ?? ''}
              onChange={(e) => set({ title: e.target.value })}
              className="text-foreground"
            />
          </FieldBlock>
          <FieldBlock label={t('config.valueLabel')}>
            <Input
              type="number"
              value={(cfg.value as number) ?? 0}
              onChange={(e) => set({ value: Number(e.target.value) })}
              className="text-foreground"
            />
          </FieldBlock>
        </>
      );
    case 'wait':
      return (
        <div className="grid grid-cols-2 gap-2">
          <FieldBlock label={t('config.amountLabel')}>
            <Input
              type="number"
              min={1}
              value={(cfg.amount as number) ?? 1}
              onChange={(e) =>
                set({ amount: Math.max(1, Number(e.target.value)) })
              }
              className="text-foreground"
            />
          </FieldBlock>
          <FieldBlock label={t('config.unitLabel')}>
            <select
              value={(cfg.unit as string) ?? 'hours'}
              onChange={(e) => set({ unit: e.target.value })}
              className="border-border bg-card dark:bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="minutes">{t('config.units.minutes')}</option>
              <option value="hours">{t('config.units.hours')}</option>
              <option value="days">{t('config.units.days')}</option>
            </select>
          </FieldBlock>
        </div>
      );
    case 'condition': {
      const subject = (cfg.subject as string) ?? 'chat_tag_presence';
      const pickSubject = (next: string) => {
        if (next === subject) return;
        // The operand means something different per subject (a tag id,
        // a field name, a time window), so a new subject starts clean.
        set({
          subject: next,
          operand:
            next === 'time_of_day' ? formatTimeRange(DEFAULT_TIME_RANGE) : '',
        });
      };
      return (
        <>
          <FieldBlock label={t('config.subjectLabel')}>
            <Select
              value={subject}
              onValueChange={(v) => v && pickSubject(String(v))}
            >
              <SelectTrigger
                className="w-full"
                aria-label={t('config.subjectLabel')}
              >
                <SelectValue>
                  {CONDITION_SUBJECTS.includes(subject)
                    ? t(`config.subjects.${subject}`)
                    : subject}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {CONDITION_SUBJECTS.map((s) => (
                  <SelectItem key={s} value={s}>
                    {t(`config.subjects.${s}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FieldBlock>
          {subject === 'chat_tag_presence' && (
            <FieldBlock label={t('chatTags.label')}>
              <ChatTagAnySelect
                value={(cfg.operand as string) ?? ''}
                onChange={(v) => set({ operand: v })}
                t={t}
              />
            </FieldBlock>
          )}
          {subject === 'contact_field' && (
            <>
              <FieldBlock label={t('config.operandLabel')}>
                <ConditionFieldSelect
                  value={(cfg.operand as string) ?? ''}
                  onChange={(operand) => set({ operand })}
                  t={t}
                />
              </FieldBlock>
              <FieldBlock label={t('config.conditionIs')}>
                <Input
                  placeholder={t('config.conditionValuePlaceholder')}
                  value={(cfg.value as string) ?? ''}
                  onChange={(e) => set({ value: e.target.value })}
                  className="text-foreground"
                />
              </FieldBlock>
            </>
          )}
          {subject === 'message_content' && (
            <FieldBlock label={t('config.conditionContains')}>
              <Input
                placeholder={t('config.conditionTextPlaceholder')}
                value={(cfg.value as string) ?? ''}
                onChange={(e) => set({ value: e.target.value })}
                className="text-foreground"
              />
            </FieldBlock>
          )}
          {subject === 'time_of_day' && (
            <TimeRangeField
              value={(cfg.operand as string) ?? ''}
              onChange={(operand) => set({ operand })}
            />
          )}
        </>
      );
    }
    case 'send_webhook':
      return (
        <>
          <FieldBlock label={t('config.urlLabel')}>
            <Input
              value={(cfg.url as string) ?? ''}
              onChange={(e) => set({ url: e.target.value })}
              className="text-foreground"
            />
          </FieldBlock>
          <FieldBlock label={t('config.bodyTemplateLabel')}>
            <Textarea
              value={(cfg.body_template as string) ?? ''}
              onChange={(e) => set({ body_template: e.target.value })}
              className="text-foreground min-h-20 font-mono text-xs"
            />
          </FieldBlock>
        </>
      );
    case 'post_team_chat':
      return (
        <>
          <FieldBlock label={t('config.teamChat.channelLabel')}>
            <TeamChatChannelSelect
              value={(cfg.channel_id as string) ?? ''}
              onChange={(v) => set({ channel_id: v })}
              t={t}
            />
          </FieldBlock>
          <FieldBlock label={t('config.messageText')}>
            <Textarea
              value={(cfg.text as string) ?? ''}
              onChange={(e) => set({ text: e.target.value })}
              placeholder={t('config.teamChat.placeholderText')}
              className="text-foreground min-h-24"
            />
            <p className="text-muted-foreground mt-1 text-xs">
              {t.raw('config.teamChat.textHint') as string}
            </p>
          </FieldBlock>
        </>
      );
    case 'close_conversation':
      return (
        <p className="text-muted-foreground text-xs">
          {t('config.closeConversationHint', {
            defaultValue:
              'Sets the conversation status to "closed". No configuration needed.',
          })}
        </p>
      );
    default:
      return null;
  }
}

/** Round-robin assign step (migration 236): an on/off switch (absent =
 *  on, so steps saved before it keep running) and who takes turns
 *  (`people`, auth user ids; none ticked = every live agent and team
 *  leader). The rotation engine decides who is eligible. */
function RoundRobinFields({
  enabled,
  people,
  onChange,
}: {
  enabled: boolean;
  people: string[];
  onChange: (patch: { enabled?: boolean; people?: string[] }) => void;
}) {
  const t = useTranslations('ChatAssignment.automation');
  const { members } = useResources();
  const options = rotationPeople(members, people);
  const switchId = useId();
  return (
    <div className="border-border bg-card-2 mb-2 space-y-3 rounded-md border p-3 last:mb-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p id={switchId} className="text-foreground text-sm font-medium">
            {t('enabled')}
          </p>
          <p className="text-muted-foreground text-xs">{t('hint')}</p>
        </div>
        <Switch
          checked={enabled}
          aria-labelledby={switchId}
          onCheckedChange={(on) => onChange({ enabled: !!on })}
        />
      </div>
      <div className="space-y-1">
        <p className="text-muted-foreground text-xs font-medium">
          {t('people')}
        </p>
        <AssignmentPeoplePicker
          people={options}
          value={people}
          onChange={(next) => onChange({ people: next })}
        />
      </div>
    </div>
  );
}

function FieldBlock({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mb-2 last:mb-0">
      <label className="text-muted-foreground mb-1 block text-xs font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

function previewFor(step: BuilderStep): string {
  switch (step.step_type) {
    case 'send_message':
      return (step.step_config.text as string) || 'no text yet';
    case 'send_buttons':
    case 'send_list':
      return (
        interactivePayloadPreviewText(asInteractive(step.step_config)) ||
        'no body yet'
      );
    case 'send_template':
      return (step.step_config.template_name as string) || 'pick a template';
    case 'wait':
      return `${step.step_config.amount ?? '?'} ${step.step_config.unit ?? ''}`;
    case 'condition':
      return `when ${step.step_config.subject ?? '?'}`;
    case 'send_webhook':
      return (step.step_config.url as string) || 'no url';
    case 'post_team_chat':
      return (step.step_config.text as string) || 'no text yet';
    default:
      return '';
  }
}

// ------------------------------------------------------------
// Serialize builder tree → API payload (flattened shape)
// ------------------------------------------------------------

interface ApiStep {
  id?: string;
  step_type: string;
  step_config: Record<string, unknown>;
  branches?: { yes?: ApiStep[]; no?: ApiStep[] };
}

export function toApiSteps(steps: BuilderStep[]): ApiStep[] {
  return steps.map((s) => ({
    id: s.id,
    step_type: s.step_type,
    step_config: s.step_config,
    branches: s.branches
      ? { yes: toApiSteps(s.branches.yes), no: toApiSteps(s.branches.no) }
      : undefined,
  }));
}

/**
 * Convert server-returned step tree (from loadStepsTree) into the
 * builder-local shape with client ids.
 */
export interface ServerStepNode {
  id: string;
  step_type: string;
  step_config: Record<string, unknown>;
  branches: { yes: ServerStepNode[]; no: ServerStepNode[] };
}

export function fromServerSteps(nodes: ServerStepNode[]): BuilderStep[] {
  return nodes.map((n) => ({
    cid: cid(),
    id: n.id,
    step_type: n.step_type as AutomationStepType,
    step_config: n.step_config ?? {},
    branches:
      n.step_type === 'condition'
        ? {
            yes: fromServerSteps(n.branches?.yes ?? []),
            no: fromServerSteps(n.branches?.no ?? []),
          }
        : undefined,
  }));
}
