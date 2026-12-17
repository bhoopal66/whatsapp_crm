'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  BarChart3,
  Bot,
  BriefcaseBusiness,
  GraduationCap,
  Languages,
  MessagesSquare,
  PencilLine,
  NotebookPen,
  AudioLines,
  ClipboardCheck,
  Command,
  UserPen,
  FlaskConical,
  Handshake,
  Sunrise,
  MessageCircleQuestionMark,
} from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/dashboard/skeleton';
import { BarChart } from '@/components/tremor/bar-chart';
import { formatCompactNumber } from '@/lib/currency';
import { format, parseISO } from 'date-fns';
import { dateFnsLocale } from '@/i18n/ui-locale';

interface UsageResponse {
  window_days: number;
  truncated: boolean;
  totals: {
    calls: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** 369: USD where known; absent from older servers. */
    cost_usd?: number;
  };
  by_mode: {
    auto_reply: { calls: number; tokens: number };
    draft: { calls: number; tokens: number };
    // Both Translate buttons (inbox messages and the composer); absent
    // from servers that predate it.
    translate?: { calls: number; tokens: number };
    // Recruiter agent drafts (migration 202); absent from older servers.
    hr_agent?: { calls: number; tokens: number };
    // Learned knowledge-base drafts (migration 290); absent from older servers.
    kb_learn?: { calls: number; tokens: number };
    // The in-chat assistant panel (migration 343); absent from older servers.
    chat_assist?: { calls: number; tokens: number };
    // Meeting notes from the note taker (migration 359); absent from older servers.
    meeting_notes?: { calls: number; tokens: number };
    // Call transcription through OpenAI (migration 369): no tokens, a
    // cost from the audio length; absent from older servers.
    call_transcribe?: { calls: number; tokens: number; cost_usd?: number };
    // Brain chat tests: the bot's reply and the judge (migration 384);
    // absent from older servers.
    brain_test?: { calls: number; tokens: number };
    // Automatic reviews of new agents' calls (migration 413); absent
    // from older servers.
    call_review?: { calls: number; tokens: number };
    // The staff assistant in the command bar (migration 420); absent
    // from older servers.
    staff_assist?: { calls: number; tokens: number };
    // Drafts for a chat's owner after the customer has waited (migration
    // 432); absent from older servers.
    owner_draft?: { calls: number; tokens: number };
    // The questions an agent writes about a withdrawal (migration 429);
    // absent from older servers.
    case_withdrawal?: { calls: number; tokens: number };
    // Deal room summaries (migration 436); absent from older servers.
    deal_room_summary?: { calls: number; tokens: number };
    // Morning briefs (migration 452); absent from older servers.
    morning_brief?: { calls: number; tokens: number };
  };
  by_model: {
    model: string;
    provider: string;
    calls: number;
    tokens: number;
  }[];
  daily: { date: string; tokens: number; calls: number }[];
}

const WINDOWS = [7, 30, 90] as const;

/**
 * Token-spend dashboard for the account's BYO key. Admin-only (spend is
 * billing-class), mirroring the `ai_usage_log` SELECT policy and the
 * `GET /api/ai/usage` route. Renders nothing for non-admins.
 */
export function AiUsageCard() {
  const t = useTranslations('AiUsage');
  const tLearn = useTranslations('KbLearn');
  const { accountId, accountRole, profileLoading } = useAuth();
  const canView = accountRole ? canEditSettings(accountRole) : false;

  const [days, setDays] = useState<number>(30);
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<UsageResponse | null>(null);
  const loadedRef = useRef<string | null>(null);

  const fetchUsage = useCallback(
    async (windowDays: number) => {
      setLoading(true);
      try {
        const res = await fetch(`/api/ai/usage?days=${windowDays}`, {
          cache: 'no-store',
        });
        const json = await res.json().catch(() => null);
        if (!res.ok) {
          toast.error(json?.error ?? t('loadFailed'));
          setData(null);
          return;
        }
        setData(json as UsageResponse);
      } catch {
        toast.error(t('loadFailed'));
        setData(null);
      } finally {
        setLoading(false);
      }
    },
    [t]
  );

  useEffect(() => {
    if (!canView || !accountId) return;
    // Refetch on account switch or window change.
    const key = `${accountId}:${days}`;
    if (loadedRef.current === key) return;
    loadedRef.current = key;
    void fetchUsage(days);
  }, [canView, accountId, days, fetchUsage]);

  if (profileLoading || !canView) return null;

  const tokensSeries = t('tokensSeries');
  const chartData =
    data?.daily.map((d) => ({
      day: format(parseISO(d.date), 'MMM d', { locale: dateFnsLocale() }),
      [tokensSeries]: d.tokens,
    })) ?? [];
  // A transcription has calls and a cost but no tokens.
  const hasSpend =
    (data?.totals.total_tokens ?? 0) > 0 || (data?.totals.calls ?? 0) > 0;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <BarChart3 className="text-primary h-4 w-4" /> {t('title')}
            </CardTitle>
            <CardDescription>{t('description')}</CardDescription>
          </div>
          <Select
            value={String(days)}
            onValueChange={(v) => setDays(Number(v))}
            items={WINDOWS.map((w) => ({
              value: String(w),
              label: t('lastDays', { days: w }),
            }))}
          >
            <SelectTrigger
              className="w-32 flex-shrink-0"
              aria-label={t('title')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {WINDOWS.map((w) => (
                <SelectItem key={w} value={String(w)}>
                  {t('lastDays', { days: w })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {loading || !data ? (
          <Skeleton className="h-[220px] w-full" />
        ) : !hasSpend ? (
          <div className="text-muted-foreground flex flex-col items-center justify-center gap-2 py-10 text-center text-sm">
            <BarChart3 className="h-8 w-8 opacity-40" />
            <p>{t('empty', { days: data.window_days })}</p>
            <p className="text-xs">{t('emptyHint')}</p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-8">
              <Stat
                label={t('totalTokens')}
                value={formatCompactNumber(data.totals.total_tokens)}
              />
              <Stat label={t('llmCalls')} value={String(data.totals.calls)} />
              <Stat
                label={t('autoReply')}
                value={formatCompactNumber(data.by_mode.auto_reply.tokens)}
                icon={Bot}
              />
              <Stat
                label={t('drafts')}
                value={formatCompactNumber(data.by_mode.draft.tokens)}
                icon={PencilLine}
              />
              <Stat
                label={t('translations')}
                value={formatCompactNumber(data.by_mode.translate?.tokens ?? 0)}
                icon={Languages}
              />
              <Stat
                label={t('hrDrafts')}
                value={formatCompactNumber(data.by_mode.hr_agent?.tokens ?? 0)}
                icon={BriefcaseBusiness}
              />
              <Stat
                label={tLearn('usageLabel')}
                value={formatCompactNumber(data.by_mode.kb_learn?.tokens ?? 0)}
                icon={GraduationCap}
              />
              <Stat
                label={t('chatAssistant')}
                value={formatCompactNumber(
                  data.by_mode.chat_assist?.tokens ?? 0
                )}
                icon={MessagesSquare}
              />
              <Stat
                label={t('meetingNotes')}
                value={formatCompactNumber(
                  data.by_mode.meeting_notes?.tokens ?? 0
                )}
                icon={NotebookPen}
              />
              <Stat
                label={t('callTranscription')}
                value={t('callsAndCost', {
                  calls: data.by_mode.call_transcribe?.calls ?? 0,
                  cost: formatUsd(data.by_mode.call_transcribe?.cost_usd ?? 0),
                })}
                icon={AudioLines}
              />
              <Stat
                label={t('brainTests')}
                value={formatCompactNumber(
                  data.by_mode.brain_test?.tokens ?? 0
                )}
                icon={FlaskConical}
              />
              <Stat
                label={t('callReviews')}
                value={formatCompactNumber(
                  data.by_mode.call_review?.tokens ?? 0
                )}
                icon={ClipboardCheck}
              />
              <Stat
                label={t('staffAssistant')}
                value={formatCompactNumber(
                  data.by_mode.staff_assist?.tokens ?? 0
                )}
                icon={Command}
              />
              <Stat
                label={t('ownerDrafts')}
                value={formatCompactNumber(
                  data.by_mode.owner_draft?.tokens ?? 0
                )}
                icon={UserPen}
              />
              <Stat
                label={t('caseQuestions')}
                value={formatCompactNumber(
                  data.by_mode.case_withdrawal?.tokens ?? 0
                )}
                icon={MessageCircleQuestionMark}
              />
              <Stat
                label={t('roomSummaries')}
                value={formatCompactNumber(
                  data.by_mode.deal_room_summary?.tokens ?? 0
                )}
                icon={Handshake}
              />
              <Stat
                label={t('morningBriefs')}
                value={formatCompactNumber(
                  data.by_mode.morning_brief?.tokens ?? 0
                )}
                icon={Sunrise}
              />
            </div>

            <div>
              <p className="text-muted-foreground mb-2 text-xs font-medium">
                {t('tokensPerDay')}
              </p>
              <BarChart
                data={chartData}
                index="day"
                categories={[tokensSeries]}
                colors={['violet']}
                valueFormatter={(v) => formatCompactNumber(v)}
                showLegend={false}
                yAxisWidth={48}
                className="h-[200px]"
              />
            </div>

            {data.by_model.length > 0 && (
              <div>
                <p className="text-muted-foreground mb-2 text-xs font-medium">
                  {t('byModel')}
                </p>
                <ul className="divide-border border-border divide-y rounded-md border">
                  {data.by_model.map((m) => (
                    <li
                      key={`${m.provider}:${m.model}`}
                      className="flex items-center justify-between px-3 py-2 text-sm"
                    >
                      <span className="min-w-0 truncate">
                        <span className="text-foreground">{m.model}</span>{' '}
                        <span className="text-muted-foreground text-xs">
                          ({m.provider})
                        </span>
                      </span>
                      <span className="text-muted-foreground flex-shrink-0 tabular-nums">
                        {t('modelRow', {
                          tokens: formatCompactNumber(m.tokens),
                          calls: m.calls,
                        })}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {data.truncated && (
              <p className="text-muted-foreground text-xs">{t('truncated')}</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Dollars with cents; a fraction of a cent still reads as more than 0. */
function formatUsd(usd: number): string {
  const digits = usd > 0 && usd < 0.01 ? 4 : 2;
  return `$${usd.toFixed(digits)}`;
}

function Stat({
  label,
  value,
  icon: Icon,
}: {
  label: string;
  value: string;
  icon?: typeof Bot;
}) {
  return (
    <div className="border-border rounded-md border p-3">
      <p className="text-muted-foreground flex items-center gap-1 text-xs">
        {Icon && <Icon className="h-3 w-3" />}
        {label}
      </p>
      <p className="text-foreground mt-1 text-lg font-semibold tabular-nums">
        {value}
      </p>
    </div>
  );
}
