'use client';

import {
  useEffect,
  useId,
  useState,
  useCallback,
  useMemo,
  useRef,
} from 'react';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import type { ParsedContactRow } from '@/lib/contacts/parse-contact-csv';
import {
  CONTACT_FILE_ACCEPT,
  contactFileProblem,
  readContactFile,
} from '@/lib/contacts/read-contact-file';
import {
  partitionRowsByPhone,
  summarizeRejectedPhones,
  withUaeCountryCode,
} from '@/lib/contacts/phone-validation';
import {
  COMPASS_ORDERS,
  compassColumns,
  compassRowToCsvRow,
  compassSelectionKey,
  compassWindowPage,
  compassWindowSize,
  DEFAULT_COMPASS_SELECTION,
  normalizeCompassSelection,
  parseCompassLimit,
  parseCompassStart,
  type CompassAudienceRow,
  type CompassOrder,
  type CompassSelection,
} from '@/lib/broadcasts/compass-audience';
import {
  compassAudienceQuery,
  estimateAudience,
  type AudienceConfig,
  type CustomFieldFilter,
} from '@/hooks/use-broadcast-sending';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useChatTags } from '@/hooks/use-chat-tags';
import type { ChatTagTree } from '@/lib/chat-tags/tree';
import { liveChatTagIds } from '@/lib/broadcasts/chat-tag-audience';
import { chatTagColor } from '@/lib/chat-tags/style';
import { AudienceNarrowSection } from '@/components/broadcasts/audience-narrow-section';
import { CHAT_TAGS_SETTINGS_HREF } from '@/components/inbox/thread-tag-bar';
import type { CustomField } from '@/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  ACTIVE_SKIP_DEFAULT_DAYS,
  normalizeSkipActiveDays,
} from '@/lib/broadcasts/active-skip';
import {
  activeSkipAfterToggle,
  activeSkipOptions,
} from '@/lib/broadcasts/active-skip-options';
import {
  Users,
  Tags,
  Filter,
  Upload,
  Building2,
  Loader2,
  ArrowRight,
  ArrowLeft,
  X,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useFailureWords } from '@/hooks/use-failure-words';

type AudienceType = AudienceConfig['type'];

/** Pause after the last audience change before re-counting. */
const ESTIMATE_DEBOUNCE_MS = 300;

/**
 * Rows of a Compass slice read for the personalize step: enough to list
 * the ERP fields the slice carries and preview its first recipient,
 * without downloading the whole slice on every keystroke.
 */
const COMPASS_SAMPLE_SIZE = 200;
type CustomFieldOperator = CustomFieldFilter['operator'];

/**
 * The step-2 count: who will be sent to, the opted-out left out, and
 * those only the active-chat rule holds back.
 */
interface Estimate {
  recipients: number;
  optedOut: number;
  busy: number;
}

interface Step2Props {
  audience: AudienceConfig;
  onUpdate: (audience: AudienceConfig) => void;
  onNext: () => void;
  onBack: () => void;
}

export function Step2SelectAudience({
  audience,
  onUpdate,
  onNext,
  onBack,
}: Step2Props) {
  const t = useTranslations('Broadcasts.wizard');
  const failureWords = useFailureWords();

  const OPERATOR_OPTIONS = useMemo<
    { value: CustomFieldOperator; label: string }[]
  >(
    () => [
      { value: 'is', label: t('selectAudience.operatorIs') },
      { value: 'is_not', label: t('selectAudience.operatorIsNot') },
      { value: 'contains', label: t('selectAudience.operatorContains') },
    ],
    [t]
  );

  const audienceOptions = useMemo<
    {
      type: AudienceType;
      label: string;
      description: string;
      icon: typeof Users;
    }[]
  >(
    () => [
      {
        type: 'all',
        label: t('selectAudience.method.all'),
        description: t('selectAudience.allDescLoading'),
        icon: Users,
      },
      {
        type: 'chat_tags',
        label: t('selectAudience.method.chatTags'),
        description: t('selectAudience.chatTagDesc'),
        icon: Tags,
      },
      {
        type: 'custom_field',
        label: t('selectAudience.method.customField'),
        description: t('selectAudience.customFieldDesc'),
        icon: Filter,
      },
      {
        type: 'csv',
        label: t('selectAudience.method.csv'),
        description: t('selectAudience.csvDesc'),
        icon: Upload,
      },
      {
        type: 'compass',
        label: t('selectAudience.method.compass'),
        description: t('selectAudience.compassDesc'),
        icon: Building2,
      },
    ],
    [t]
  );
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loadingFields, setLoadingFields] = useState(false);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [loadingCount, setLoadingCount] = useState(false);
  // "Skip numbers with an active chat or an open application": absent
  // reads as ticked (normalizeSkipActiveDays), only a stored 0 is off.
  const activeSkipDays = normalizeSkipActiveDays(audience.skipActiveDays);
  const activeSkipOn = activeSkipDays > 0;
  // The period to restore when the box is ticked again.
  const [lastActivePeriod, setLastActivePeriod] = useState(() =>
    activeSkipOn ? activeSkipDays : ACTIVE_SKIP_DEFAULT_DAYS
  );
  const shownActivePeriod = activeSkipOn ? activeSkipDays : lastActivePeriod;
  const activeSkipId = useId();
  const activeSkipDescId = useId();
  const activeSkipPeriodLabelId = useId();
  const activeSkipItems = useMemo(
    () =>
      activeSkipOptions(shownActivePeriod).map((o) => ({
        value: String(o.days),
        label:
          o.months === null
            ? t('selectAudience.activeSkipDays', { count: o.days })
            : t('selectAudience.activeSkipMonths', { count: o.months }),
      })),
    [shownActivePeriod, t]
  );
  const { accountId } = useAuth();
  const canEditSettings = useCan('edit-settings');
  // Chat tags pick the audience and the exclude list alike.
  const { tags: chatTags, tree: chatTagTree } = useChatTags();
  const chatTagsLoading = chatTags === null;
  const noChatTags = !chatTagsLoading && chatTagTree.mains.length === 0;
  // The picked tags less any deleted meanwhile (`liveChatTagIds`): what
  // is validated, counted, toggled and handed on, so a vanished tag can
  // neither keep Next enabled nor send to nobody.
  const chatTagIds = useMemo(
    () => liveChatTagIds(audience.chatTagIds, chatTagTree, !chatTagsLoading),
    [audience.chatTagIds, chatTagTree, chatTagsLoading]
  );
  const excludeChatTagIds = useMemo(
    () =>
      liveChatTagIds(audience.excludeChatTagIds, chatTagTree, !chatTagsLoading),
    [audience.excludeChatTagIds, chatTagTree, chatTagsLoading]
  );

  // Compass audience: how many customers have a phone (the list the
  // slice is cut from), and a sample of the slice for the personalize
  // step. Both are read with the send's own query
  // (`compassAudienceQuery`), so what is previewed is what is sent.
  const [compassTotal, setCompassTotal] = useState<number | null>(null);
  const [compassLoading, setCompassLoading] = useState(false);
  const [compassError, setCompassError] = useState<string | null>(null);
  const [compassPhoneWarning, setCompassPhoneWarning] = useState<string | null>(
    null
  );
  const compassSelection = useMemo(
    () => normalizeCompassSelection(audience.compass),
    [audience.compass]
  );
  // The sample lands after a debounce and a round trip; writing it into
  // the audience captured when the request started would undo anything
  // changed meanwhile (the frequency cap, say), so it merges into the
  // latest one.
  const audienceRef = useRef(audience);
  useEffect(() => {
    audienceRef.current = audience;
  }, [audience]);
  const compassSeq = useRef(0);
  useEffect(() => {
    if (audience.type !== 'compass' || !accountId) return;
    const seq = ++compassSeq.current;
    const selection = compassSelection;
    const timer = setTimeout(async () => {
      setCompassLoading(true);
      const mergeSample = (patch: Partial<AudienceConfig>) => {
        const latest = audienceRef.current;
        if (latest.type === 'compass') onUpdate({ ...latest, ...patch });
      };
      try {
        const supabase = createClient();
        const page = compassWindowPage(selection, 0, COMPASS_SAMPLE_SIZE);
        const [countRes, sampleRes] = await Promise.all([
          supabase
            .from('compass_contacts')
            .select('id', { count: 'exact', head: true })
            .eq('account_id', accountId)
            .not('phone_normalized', 'is', null),
          page
            ? compassAudienceQuery(supabase, accountId, selection.order).range(
                page.from,
                page.to
              )
            : null,
        ]);
        if (seq !== compassSeq.current) return;
        if (countRes.error) throw new Error(countRes.error.message);
        const total = countRes.count ?? 0;
        // A start past the end has nothing to sample; whatever the
        // range read answered there is not worth an error.
        if (sampleRes?.error && compassWindowSize(selection, total) > 0) {
          throw new Error(sampleRes.error.message);
        }
        const rows = (
          sampleRes?.error ? [] : (sampleRes?.data ?? [])
        ) as CompassAudienceRow[];
        // Same rule the send applies: a number the contact rules refuse
        // is skipped. Only the sample is checked here, so say so.
        const { valid, rejected } = partitionRowsByPhone(
          rows.map(compassRowToCsvRow)
        );
        setCompassTotal(total);
        setCompassError(null);
        setCompassPhoneWarning(
          rejected.length > 0 ? summarizeRejectedPhones(rejected) : null
        );
        mergeSample({
          csvColumns: compassColumns(valid),
          compassSample: valid[0],
          compassSampleRows: valid,
          compassSampleKey: compassSelectionKey(selection),
        });
      } catch (err) {
        if (seq !== compassSeq.current) return;
        setCompassTotal(null);
        setCompassPhoneWarning(null);
        setCompassError(failureWords(err));
        mergeSample({
          csvColumns: undefined,
          compassSample: undefined,
          compassSampleRows: undefined,
          compassSampleKey: undefined,
        });
      } finally {
        if (seq === compassSeq.current) setCompassLoading(false);
      }
    }, ESTIMATE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [audience.type, accountId, compassSelection, onUpdate, failureWords]);

  function updateCompass(patch: Partial<CompassSelection>) {
    onUpdate({
      ...audience,
      compass: normalizeCompassSelection({ ...compassSelection, ...patch }),
    });
  }

  // The start and count fields hold what was typed, not the selection:
  // deriving them from it snapped a cleared start back to "1", so
  // clearing it and typing "500" read "1500". A valid entry is committed
  // to the selection as it is typed; an invalid one keeps Next disabled.
  // Seeded from the selection, since the wizard can come back here.
  const [compassStartText, setCompassStartText] = useState(() =>
    String(compassSelection.offset + 1)
  );
  const [compassLimitText, setCompassLimitText] = useState(() =>
    compassSelection.limit === null ? '' : String(compassSelection.limit)
  );
  const compassStartValid = parseCompassStart(compassStartText) !== null;
  const compassLimitValid = parseCompassLimit(compassLimitText) !== null;

  function onCompassStartChange(text: string) {
    setCompassStartText(text);
    const offset = parseCompassStart(text);
    if (offset !== null) updateCompass({ offset });
  }

  function onCompassLimitChange(text: string) {
    setCompassLimitText(text);
    const parsed = parseCompassLimit(text);
    if (parsed !== null) updateCompass({ limit: parsed.limit });
  }

  // Lazy-load custom fields only when that audience type is active.
  useEffect(() => {
    if (audience.type !== 'custom_field') return;
    async function fetchFields() {
      setLoadingFields(true);
      try {
        const supabase = createClient();
        const { data } = await supabase
          .from('custom_fields')
          .select('*')
          .order('field_name');
        setCustomFields(data ?? []);
      } finally {
        setLoadingFields(false);
      }
    }
    fetchFields();
  }, [audience.type]);

  // Audience estimate: `estimateAudience` (use-broadcast-sending.ts)
  // counts what the send's `resolveAudience` will produce — the base
  // list, minus contacts whose chat carries an excluded chat tag or whom
  // the frequency cap skips, minus every customer who asked not to be
  // messaged, minus those with an active chat or an open application
  // while that box is ticked — so the number here is the number sent. Debounced so a
  // burst of toggles asks once.
  //
  // A Compass slice is counted from `compassTotal` (already read for
  // the sample) and is approximate: its numbers are only read at send,
  // where exclusions, opt-outs and the frequency cap can still lower it
  // (noted under the estimate).
  const estimateSeq = useRef(0);
  const fetchEstimate = useCallback(async () => {
    const seq = ++estimateSeq.current;
    const commit = (next: Estimate | null) => {
      if (seq !== estimateSeq.current) return; // superseded
      setEstimate(next);
      setLoadingCount(false);
    };

    if (audience.type === 'compass') {
      commit(
        compassTotal === null
          ? null
          : {
              recipients: compassWindowSize(compassSelection, compassTotal),
              optedOut: 0,
              busy: 0,
            }
      );
      return;
    }

    setLoadingCount(true);
    try {
      // Null while the audience is only partly configured.
      commit(
        await estimateAudience(createClient(), accountId, {
          type: audience.type,
          chatTagIds,
          chatTagMatch: audience.chatTagMatch,
          bankCodes: audience.bankCodes,
          bankSource: audience.bankSource,
          leadSources: audience.leadSources,
          customField: audience.customField,
          csvContacts: audience.csvContacts,
          excludeChatTagIds,
          skipRecentDays: audience.skipRecentDays,
          skipActiveDays: audience.skipActiveDays,
        })
      );
    } catch (err) {
      console.error('[broadcast] audience estimate failed:', err);
      commit(null);
    }
  }, [
    accountId,
    audience.type,
    chatTagIds,
    audience.chatTagMatch,
    audience.bankCodes,
    audience.bankSource,
    audience.leadSources,
    audience.customField,
    audience.csvContacts,
    excludeChatTagIds,
    audience.skipRecentDays,
    audience.skipActiveDays,
    compassSelection,
    compassTotal,
  ]);

  useEffect(() => {
    const timer = setTimeout(fetchEstimate, ESTIMATE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [fetchEstimate]);

  // CSV or Excel audience. Parsed in the browser with the same parser
  // the contacts importer uses (a `phone` column, optional `name`; an
  // export's "Phone Number" / "Customer Name" headers work too); an
  // `.xlsx` is read into the same table of cells first (`read-xlsx.ts`).
  // The rows ride along in `audience.csvContacts` and are upserted as
  // contacts at send time (`use-broadcast-sending.ts`). Every column
  // is kept (`values`) so the personalize step can map a template
  // variable to any of them, not just the ones the importer knows.
  const csvInputRef = useRef<HTMLInputElement>(null);
  const [csvFileName, setCsvFileName] = useState<string | null>(null);
  const [csvError, setCsvError] = useState<string | null>(null);
  const [csvPhoneWarning, setCsvPhoneWarning] = useState<string | null>(null);
  // The parsed file, kept so the UAE option re-runs the phone check
  // without asking for the file again.
  const [csvParsed, setCsvParsed] = useState<{
    rows: ParsedContactRow[];
    columns: string[];
    skippedNoPhone: number;
    badLines: number[];
  } | null>(null);
  const [csvAssumeUae, setCsvAssumeUae] = useState(false);

  function applyCsvRows(
    parsed: {
      rows: ParsedContactRow[];
      columns: string[];
      badLines: number[];
    },
    assumeUae: boolean
  ) {
    // Rows become contacts at send time. A number without its country
    // code (or an Excel "9.71505E+11") would be created and messaged,
    // reported 'sent', and reach nobody — so it is left out here and
    // named, while the rest of the file still goes. The UAE option is
    // the uploader vouching for the country of the local ones.
    const { valid, rejected } = partitionRowsByPhone(
      assumeUae
        ? parsed.rows.map((r) => ({ ...r, phone: withUaeCountryCode(r.phone) }))
        : parsed.rows
    );
    const warnings = [
      rejected.length > 0 ? summarizeRejectedPhones(rejected) : null,
      parsed.badLines.length > 0
        ? t('selectAudience.csvBadLines', { lines: parsed.badLines.join(', ') })
        : null,
    ].filter(Boolean);
    setCsvPhoneWarning(warnings.join(' ') || null);
    onUpdate({
      ...audience,
      csvContacts: valid.map((r) => ({
        phone: r.phone,
        name: r.name,
        company: r.company,
        values: r.values,
      })),
      csvColumns: parsed.columns,
    });
  }

  async function handleCsvFile(file: File | undefined) {
    if (!file) return;
    setCsvError(null);
    setCsvPhoneWarning(null);
    setCsvParsed(null);
    // A new file starts unticked: the +971 promise was made about the
    // previous one, and carried over it would turn another country's
    // local numbers into UAE numbers of strangers.
    setCsvAssumeUae(false);
    const fail = (message: string) => {
      setCsvError(message);
      onUpdate({ ...audience, csvContacts: undefined, csvColumns: undefined });
    };
    try {
      const { rows, columns, phoneColumn, skippedNoPhone, badLines } =
        await readContactFile(file);
      if (phoneColumn === null) {
        fail(t('selectAudience.errorCsvMissingPhone'));
        return;
      }
      const parsed = { rows, columns, skippedNoPhone, badLines };
      setCsvParsed(parsed);
      setCsvFileName(file.name);
      applyCsvRows(parsed, false);
    } catch (err) {
      const { key, reason } = contactFileProblem(err);
      fail(t(`selectAudience.${key}`, { reason }));
    }
  }

  function toggleChatTag(key: 'chatTagIds' | 'excludeChatTagIds', id: string) {
    const current =
      (key === 'chatTagIds' ? chatTagIds : excludeChatTagIds) ?? [];
    const updated = current.includes(id)
      ? current.filter((x) => x !== id)
      : [...current, id];
    onUpdate({ ...audience, chatTagIds, excludeChatTagIds, [key]: updated });
  }

  // Next hands on the live lists, so the confirm step and the send
  // never see a deleted tag's id.
  function handleNext() {
    if (
      chatTagIds !== audience.chatTagIds ||
      excludeChatTagIds !== audience.excludeChatTagIds
    ) {
      onUpdate({ ...audience, chatTagIds, excludeChatTagIds });
    }
    onNext();
  }

  function updateCustomField(patch: Partial<CustomFieldFilter>) {
    const prev = audience.customField ?? {
      fieldId: '',
      operator: 'is' as CustomFieldOperator,
      value: '',
    };
    onUpdate({ ...audience, customField: { ...prev, ...patch } });
  }

  const isValid =
    audience.type === 'all' ||
    // Not before the tags load: only then are deleted ones known.
    (audience.type === 'chat_tags' &&
      !chatTagsLoading &&
      chatTagIds &&
      chatTagIds.length > 0) ||
    (audience.type === 'custom_field' &&
      !!audience.customField?.fieldId &&
      audience.customField.value.length > 0) ||
    (audience.type === 'csv' &&
      audience.csvContacts &&
      audience.csvContacts.length > 0) ||
    (audience.type === 'compass' &&
      compassStartValid &&
      compassLimitValid &&
      !compassLoading &&
      // Not a sample still standing in for the previous selection (Next
      // clicked inside the debounce): the preview must match the slice.
      audience.compassSampleKey === compassSelectionKey(compassSelection) &&
      compassTotal !== null &&
      compassWindowSize(compassSelection, compassTotal) > 0);

  const compassWindow =
    compassTotal === null
      ? 0
      : compassWindowSize(compassSelection, compassTotal);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-foreground text-lg font-semibold">
          {t('selectAudience.title')}
        </h2>
        <p className="text-muted-foreground mt-1 text-sm">
          {t('selectAudience.subtitle')}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {audienceOptions.map(
          (option: {
            type: AudienceType;
            label: string;
            description: string;
            icon: typeof Users;
          }) => {
            const isSelected = audience.type === option.type;
            const Icon = option.icon;
            // No chat tags yet: nothing to pick, so not a choice — say
            // where they are set up (a link for those who can).
            if (option.type === 'chat_tags' && noChatTags && !isSelected) {
              return (
                <div
                  key={option.type}
                  className="border-border bg-card/50 flex items-start gap-3 rounded-xl border border-dashed p-4"
                >
                  <div className="bg-muted text-muted-foreground flex h-9 w-9 shrink-0 items-center justify-center rounded-lg">
                    <Icon className="h-4 w-4" />
                  </div>
                  <div>
                    <p className="text-muted-foreground text-sm font-medium">
                      {option.label}
                    </p>
                    <p className="text-muted-foreground mt-0.5 text-xs">
                      {t('selectAudience.chatTagsSetupHint')}
                    </p>
                    {canEditSettings && (
                      <Link
                        href={CHAT_TAGS_SETTINGS_HREF}
                        className="text-foreground mt-1 inline-block text-xs underline underline-offset-2"
                      >
                        {t('selectAudience.chatTagsSetupLink')}
                      </Link>
                    )}
                  </div>
                </div>
              );
            }
            return (
              <button
                key={option.type}
                onClick={() => {
                  // Switching to Compass starts from the default slice
                  // (see `compass` below), so the fields start from it too.
                  if (
                    option.type === 'compass' &&
                    audience.type !== 'compass'
                  ) {
                    const next = normalizeCompassSelection(
                      audience.compass ?? DEFAULT_COMPASS_SELECTION
                    );
                    setCompassStartText(String(next.offset + 1));
                    setCompassLimitText(
                      next.limit === null ? '' : String(next.limit)
                    );
                  }
                  onUpdate({
                    ...audience,
                    type: option.type,
                    // Wipe shape fields from other types to avoid stale
                    // config leaking across selections.
                    chatTagIds:
                      option.type === 'chat_tags'
                        ? audience.chatTagIds
                        : undefined,
                    // Track D U14: the narrowing filters do not apply to a
                    // CSV or Compass list; match-all is a chat-tag setting.
                    chatTagMatch:
                      option.type === 'chat_tags'
                        ? audience.chatTagMatch
                        : undefined,
                    bankCodes:
                      option.type === 'csv' || option.type === 'compass'
                        ? undefined
                        : audience.bankCodes,
                    leadSources:
                      option.type === 'csv' || option.type === 'compass'
                        ? undefined
                        : audience.leadSources,
                    customField:
                      option.type === 'custom_field'
                        ? audience.customField
                        : undefined,
                    csvContacts:
                      option.type === 'csv' ? audience.csvContacts : undefined,
                    // A Compass audience fills csvColumns from its sample;
                    // keep them only while it stays a Compass audience.
                    csvColumns:
                      option.type === 'csv' ||
                      (option.type === 'compass' && audience.type === 'compass')
                        ? audience.csvColumns
                        : undefined,
                    compass:
                      option.type === 'compass'
                        ? (audience.compass ?? DEFAULT_COMPASS_SELECTION)
                        : undefined,
                    compassSample:
                      option.type === 'compass'
                        ? audience.compassSample
                        : undefined,
                    compassSampleRows:
                      option.type === 'compass'
                        ? audience.compassSampleRows
                        : undefined,
                    compassSampleKey:
                      option.type === 'compass'
                        ? audience.compassSampleKey
                        : undefined,
                  });
                }}
                className={`flex items-start gap-3 rounded-xl border p-4 text-start transition-all ${
                  isSelected
                    ? 'border-primary bg-primary/5 ring-primary/30 ring-1'
                    : 'border-border bg-card/50 hover:border-border'
                }`}
              >
                <div
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                    isSelected
                      ? 'bg-primary/10 text-primary'
                      : 'bg-muted text-muted-foreground'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                </div>
                <div>
                  <p className="text-foreground text-sm font-medium">
                    {option.label}
                  </p>
                  <p className="text-muted-foreground mt-0.5 text-xs">
                    {option.description}
                  </p>
                </div>
              </button>
            );
          }
        )}
      </div>

      {audience.type === 'chat_tags' && (
        <div className="border-border bg-card/50 rounded-xl border p-4">
          <p className="text-foreground mb-3 text-sm font-medium">
            {t('selectAudience.selectChatTags')}
          </p>
          {chatTagsLoading ? (
            <Loader2 className="text-primary h-5 w-5 animate-spin" />
          ) : noChatTags ? (
            <p className="text-muted-foreground text-xs">
              {t('selectAudience.chatTagsSetupHint')}
            </p>
          ) : (
            <ChatTagPicker
              tree={chatTagTree}
              selected={chatTagIds}
              onToggle={(id) => toggleChatTag('chatTagIds', id)}
              tone="include"
            />
          )}
          {!chatTagsLoading && !noChatTags && (
            <div className="mt-4">
              <div className="flex flex-wrap gap-2" role="group">
                {(['any', 'all'] as const).map((mode) => {
                  const on = (audience.chatTagMatch ?? 'any') === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={on}
                      onClick={() =>
                        onUpdate({ ...audience, chatTagMatch: mode })
                      }
                      className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                        on
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border bg-card text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {t(
                        mode === 'any'
                          ? 'selectAudience.matchAny'
                          : 'selectAudience.matchAll'
                      )}
                    </button>
                  );
                })}
              </div>
              <p className="text-muted-foreground mt-2 text-xs">
                {t('selectAudience.matchHelp')}
              </p>
            </div>
          )}
        </div>
      )}

      {audience.type === 'custom_field' && (
        <div className="border-border bg-card/50 space-y-3 rounded-xl border p-4">
          <p className="text-foreground text-sm font-medium">
            {t('selectAudience.method.customField')}
          </p>
          {loadingFields ? (
            <Loader2 className="text-primary h-5 w-5 animate-spin" />
          ) : customFields.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              {t('selectAudience.errorLoadFields')}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_140px_minmax(0,1fr)]">
              <select
                value={audience.customField?.fieldId ?? ''}
                onChange={(e) => updateCustomField({ fieldId: e.target.value })}
                className="border-border bg-card dark:bg-muted text-foreground focus:border-primary focus:ring-primary h-9 rounded-lg border px-2.5 text-sm outline-none focus:ring-1"
              >
                <option value="">{t('selectAudience.selectField')}</option>
                {customFields.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.field_name}
                  </option>
                ))}
              </select>
              <select
                value={audience.customField?.operator ?? 'is'}
                onChange={(e) =>
                  updateCustomField({
                    operator: e.target.value as CustomFieldOperator,
                  })
                }
                className="border-border bg-card dark:bg-muted text-foreground focus:border-primary focus:ring-primary h-9 rounded-lg border px-2.5 text-sm outline-none focus:ring-1"
              >
                {OPERATOR_OPTIONS.map(
                  (op: { value: CustomFieldOperator; label: string }) => (
                    <option key={op.value} value={op.value}>
                      {op.label}
                    </option>
                  )
                )}
              </select>
              <input
                type="text"
                value={audience.customField?.value ?? ''}
                onChange={(e) => updateCustomField({ value: e.target.value })}
                placeholder={t('selectAudience.valuePlaceholder')}
                className="border-border bg-card dark:bg-muted text-foreground placeholder:text-muted-foreground focus:border-primary focus:ring-primary h-9 rounded-lg border px-2.5 text-sm outline-none focus:ring-1"
              />
            </div>
          )}
        </div>
      )}

      {audience.type === 'csv' && (
        <div className="border-border bg-card/50 rounded-xl border p-4">
          <p className="text-foreground mb-1 text-sm font-medium">
            {t('selectAudience.uploadCsv')}
          </p>
          <p className="text-muted-foreground mb-3 text-xs">
            {t('selectAudience.csvFormatDesc')}{' '}
            <a
              href="/templates/broadcast-contacts.csv"
              download
              className="text-foreground underline underline-offset-2"
            >
              {t('selectAudience.downloadTemplate')}
            </a>
          </p>
          <input
            ref={csvInputRef}
            type="file"
            accept={CONTACT_FILE_ACCEPT}
            className="hidden"
            onChange={(e) => {
              void handleCsvFile(e.target.files?.[0]);
              // Allow re-selecting the same file after a fix.
              e.target.value = '';
            }}
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => csvInputRef.current?.click()}
            >
              <Upload className="h-4 w-4" />
              {t('selectAudience.uploadCsv')}
            </Button>
            {csvFileName && (
              <span className="text-muted-foreground text-xs">
                {csvFileName}
              </span>
            )}
          </div>
          {csvError && (
            <p className="text-destructive mt-2 text-xs">{csvError}</p>
          )}
          {!csvError && audience.csvContacts && (
            <p className="text-foreground mt-2 text-xs">
              {t('selectAudience.csvContactsFound', {
                count: audience.csvContacts.length,
              })}
            </p>
          )}
          {!csvError && csvParsed && csvParsed.skippedNoPhone > 0 && (
            <p className="text-muted-foreground mt-1 text-xs">
              {t('selectAudience.rowsWithoutPhone', {
                count: csvParsed.skippedNoPhone,
              })}
            </p>
          )}
          {!csvError && csvPhoneWarning && (
            <p className="text-warning mt-1 text-xs">{csvPhoneWarning}</p>
          )}
          {!csvError && csvParsed && (
            <label className="text-foreground mt-3 flex items-center gap-2 text-xs">
              <Checkbox
                checked={csvAssumeUae}
                onCheckedChange={(checked) => {
                  setCsvAssumeUae(checked);
                  applyCsvRows(csvParsed, checked);
                }}
              />
              {t('selectAudience.assumeUaeNumbers')}
            </label>
          )}
        </div>
      )}

      {audience.type === 'compass' && (
        <div className="border-border bg-card/50 space-y-3 rounded-xl border p-4">
          <p className="text-foreground text-sm font-medium">
            {t('selectAudience.method.compass')}
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_140px_140px]">
            <label className="space-y-1">
              <span className="text-muted-foreground block text-xs font-medium">
                {t('selectAudience.compassOrder')}
              </span>
              <select
                value={compassSelection.order}
                onChange={(e) =>
                  updateCompass({ order: e.target.value as CompassOrder })
                }
                className="border-border bg-card dark:bg-muted text-foreground focus:border-primary focus:ring-primary h-9 w-full rounded-lg border px-2.5 text-sm outline-none focus:ring-1"
              >
                {COMPASS_ORDERS.map((order) => (
                  <option key={order} value={order}>
                    {t(`selectAudience.compassOrders.${order}`)}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-muted-foreground block text-xs font-medium">
                {t('selectAudience.compassStart')}
              </span>
              {/* Positions are 1-based on screen; the offset is 0-based.
                  Text, not type="number": a number input reports a
                  half-typed "5e" as "", which the count would read as
                  "all". */}
              <Input
                type="text"
                inputMode="numeric"
                value={compassStartText}
                aria-invalid={!compassStartValid}
                onChange={(e) => onCompassStartChange(e.target.value)}
                className="border-border text-foreground"
              />
              {!compassStartValid && (
                <span className="text-destructive block text-xs">
                  {t('selectAudience.compassStartInvalid')}
                </span>
              )}
            </label>
            <label className="space-y-1">
              <span className="text-muted-foreground block text-xs font-medium">
                {t('selectAudience.compassLimit')}
              </span>
              <Input
                type="text"
                inputMode="numeric"
                value={compassLimitText}
                aria-invalid={!compassLimitValid}
                placeholder={t('selectAudience.compassLimitAll')}
                onChange={(e) => onCompassLimitChange(e.target.value)}
                className="border-border text-foreground"
              />
              {!compassLimitValid && (
                <span className="text-destructive block text-xs">
                  {t('selectAudience.compassLimitInvalid')}
                </span>
              )}
            </label>
          </div>
          <p className="text-muted-foreground text-xs">
            {t('selectAudience.compassHint')}
          </p>
          {/* With a field that does not parse, the selection still holds
              the last valid one — showing its range beside the red hint
              would describe a slice that is not the one on screen. */}
          {!compassStartValid || !compassLimitValid ? null : compassLoading ? (
            <Loader2 className="text-primary h-4 w-4 animate-spin" />
          ) : compassError ? (
            <p className="text-destructive text-xs">
              {t('selectAudience.compassError', { error: compassError })}
            </p>
          ) : compassTotal === 0 ? (
            <p className="text-warning text-xs">
              {t('selectAudience.compassNone')}
            </p>
          ) : compassTotal !== null && compassWindow === 0 ? (
            <p className="text-warning text-xs">
              {t('selectAudience.compassWindowEmpty', { total: compassTotal })}
            </p>
          ) : compassTotal !== null ? (
            <p className="text-foreground text-xs">
              {t('selectAudience.compassWindow', {
                from: compassSelection.offset + 1,
                to: compassSelection.offset + compassWindow,
                total: compassTotal,
              })}
            </p>
          ) : null}
          {!compassLoading && !compassError && compassPhoneWarning && (
            <p className="text-warning text-xs">
              {t('selectAudience.compassPhoneWarning', {
                summary: compassPhoneWarning,
              })}
            </p>
          )}
        </div>
      )}

      {/* Track D U14: bank and lead-source filters (not for CSV/Compass) */}
      {audience.type !== 'csv' && audience.type !== 'compass' && (
        <AudienceNarrowSection audience={audience} onUpdate={onUpdate} />
      )}

      {/* Exclude list — applies regardless of audience type */}
      <div className="border-border bg-card/50 rounded-xl border p-4">
        <div className="mb-3 flex items-center gap-2">
          <X className="text-destructive h-4 w-4" />
          <p className="text-foreground text-sm font-medium">
            {t('selectAudience.excludeChatTags')}
          </p>
        </div>
        {chatTagsLoading ? (
          <Loader2 className="text-primary h-5 w-5 animate-spin" />
        ) : noChatTags ? (
          <p className="text-muted-foreground text-xs">
            {t('selectAudience.chatTagsSetupHint')}
          </p>
        ) : (
          <ChatTagPicker
            tree={chatTagTree}
            selected={excludeChatTagIds}
            onToggle={(id) => toggleChatTag('excludeChatTagIds', id)}
            tone="exclude"
          />
        )}
      </div>

      {/* Frequency cap — applies regardless of audience type, and again
          to each recipient when the campaign is sent. */}
      <div className="border-border bg-card/50 rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-foreground text-sm font-medium">
              {t('selectAudience.frequencyCap')}
            </p>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {t('selectAudience.frequencyCapDesc')}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Input
              type="number"
              min={0}
              max={365}
              value={audience.skipRecentDays ?? 0}
              onChange={(e) =>
                onUpdate({
                  ...audience,
                  skipRecentDays: Math.max(
                    0,
                    Math.min(365, Math.floor(Number(e.target.value) || 0))
                  ),
                })
              }
              className="border-border text-foreground w-20"
            />
            <span className="text-muted-foreground text-xs">
              {t('selectAudience.frequencyCapDays')}
            </span>
          </div>
        </div>
      </div>

      {/* Active chat or open application — applies regardless of
          audience type, and again to each recipient when the campaign is
          sent (lib/broadcasts/active-skip.ts). */}
      <div className="border-border bg-card/50 rounded-xl border p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 items-start gap-2 sm:flex-1">
            <Checkbox
              id={activeSkipId}
              aria-describedby={activeSkipDescId}
              checked={activeSkipOn}
              onCheckedChange={(checked) => {
                if (!checked) setLastActivePeriod(activeSkipDays);
                onUpdate({
                  ...audience,
                  skipActiveDays: activeSkipAfterToggle(
                    checked,
                    lastActivePeriod
                  ),
                });
              }}
              className="mt-0.5"
            />
            <div className="min-w-0">
              <label
                htmlFor={activeSkipId}
                className="text-foreground cursor-pointer text-sm font-medium"
              >
                {t('selectAudience.activeSkip')}
              </label>
              <p
                id={activeSkipDescId}
                className="text-muted-foreground mt-0.5 text-xs"
              >
                {t('selectAudience.activeSkipDesc')}
              </p>
            </div>
          </div>
          <div className="space-y-1 ps-6 sm:ps-0">
            <span
              id={activeSkipPeriodLabelId}
              className="text-muted-foreground block text-xs"
            >
              {t('selectAudience.activeSkipPeriod')}
            </span>
            <Select
              value={String(shownActivePeriod)}
              onValueChange={(v) => {
                const days = Number(v);
                if (!Number.isFinite(days) || days <= 0) return;
                setLastActivePeriod(days);
                onUpdate({ ...audience, skipActiveDays: days });
              }}
              disabled={!activeSkipOn}
              items={activeSkipItems}
            >
              <SelectTrigger
                aria-labelledby={activeSkipPeriodLabelId}
                className="border-border text-foreground w-36"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {activeSkipItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      {/* Audience Summary */}
      <div className="border-border bg-card/50 rounded-xl border p-4">
        <p className="text-foreground mb-2 text-sm font-medium">
          Audience Summary
        </p>
        {loadingCount || (audience.type === 'compass' && compassLoading) ? (
          <div className="flex items-center gap-2">
            <Loader2 className="text-primary h-4 w-4 animate-spin" />
            <span className="text-muted-foreground text-xs">Calculating…</span>
          </div>
        ) : estimate !== null ? (
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Users className="text-primary h-4 w-4" />
              <span className="text-foreground text-sm">
                {estimate.recipients.toLocaleString()}
              </span>
              <span className="text-muted-foreground text-xs">
                estimated recipients
              </span>
              {audience.type === 'compass' && (
                <span className="text-muted-foreground text-xs">
                  · {t('selectAudience.compassEstimateNote')}
                </span>
              )}
            </div>
            {estimate.optedOut > 0 && (
              <p className="text-muted-foreground text-xs">
                {t('selectAudience.optedOutSkipped', {
                  count: estimate.optedOut,
                })}
              </p>
            )}
            {estimate.busy > 0 && (
              <p className="text-muted-foreground text-xs">
                {t('selectAudience.activeSkipped', {
                  count: estimate.busy,
                })}
              </p>
            )}
          </div>
        ) : (
          <p className="text-muted-foreground text-xs">
            Select an audience type to see the estimate.
          </p>
        )}
      </div>

      <div className="border-border flex items-center justify-between border-t pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
          {t('back')}
        </Button>
        <Button
          onClick={handleNext}
          disabled={!isValid}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4 rtl:rotate-180" />
        </Button>
      </div>
    </div>
  );
}

const CHAT_TAG_TONE = {
  include: 'border-primary/30 bg-primary/10 text-primary',
  exclude: 'border-destructive/30 bg-destructive-soft text-destructive',
} as const;

/**
 * The account's chat tags as toggles: each main tag, its sub-tags
 * indented beneath it, each with its colour dot (the inbox filter's
 * look). A main tag matches its chats whatever the sub-tag; a sub-tag
 * only its own.
 */
function ChatTagPicker({
  tree,
  selected,
  onToggle,
  tone,
}: {
  tree: ChatTagTree;
  selected: readonly string[] | undefined;
  onToggle: (id: string) => void;
  tone: keyof typeof CHAT_TAG_TONE;
}) {
  const option = (tag: { id: string; name: string; color: string }) => {
    const on = selected?.includes(tag.id) ?? false;
    return (
      <button
        key={tag.id}
        type="button"
        aria-pressed={on}
        onClick={() => onToggle(tag.id)}
        className={`flex w-full min-w-0 items-center gap-2 rounded-lg border px-3 py-1.5 text-start text-xs font-medium transition-all ${
          on
            ? CHAT_TAG_TONE[tone]
            : 'border-border bg-muted text-muted-foreground hover:border-border'
        }`}
      >
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: chatTagColor(tag.color) }}
        />
        <span className="truncate">{tag.name}</span>
      </button>
    );
  };
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {tree.mains.map((main) => (
        <div key={main.id} className="space-y-1">
          {option(main)}
          {main.subs.length > 0 && (
            <div className="space-y-1 ps-6">{main.subs.map(option)}</div>
          )}
        </div>
      ))}
    </div>
  );
}
