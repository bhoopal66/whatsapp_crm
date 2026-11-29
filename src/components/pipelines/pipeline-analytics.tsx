"use client";

import { useMemo } from "react";
import type { PipelineStage } from "@/types";
import type { BoardDeal } from "@/lib/pipelines/board-deal";
import {
  DollarSign,
  TrendingUp,
  Target,
  BarChart3,
  Trophy,
  XCircle,
  Info,
} from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAuth } from "@/hooks/use-auth";
import {
  currencyAverages,
  currencyTotals,
  formatCurrencyTotals,
} from "@/lib/currency-totals";
import { useTranslations } from "next-intl";

interface PipelineAnalyticsProps {
  stages: PipelineStage[];
  deals: BoardDeal[];
}

/**
 * Weighted pipeline value: value × per-stage probability.
 * First stage ≈ 10%, stages interpolate up to 90% before the final stage,
 * final stage (Won) = 100%. Lost deals excluded.
 */
function computeStageProbability(
  stage: PipelineStage,
  sortedStages: PipelineStage[],
): number {
  const n = sortedStages.length;
  if (n <= 1) return 1;
  const index = sortedStages.findIndex((s) => s.id === stage.id);
  if (index < 0) return 0;
  if (index === n - 1) return 1;
  const slots = n - 1;
  if (slots <= 1) return 0.1;
  const t = index / (slots - 1);
  return 0.1 + t * (0.9 - 0.1);
}

export function PipelineAnalytics({ stages, deals }: PipelineAnalyticsProps) {
  const t = useTranslations("Pipelines.analytics");
  const { defaultCurrency } = useAuth();
  const sortedStages = useMemo(
    () => [...stages].sort((a, b) => a.position - b.position),
    [stages],
  );

  const stats = useMemo(() => {
    const active = deals.filter((d) => d.status !== "lost");
    const openDeals = active.filter((d) => d.status !== "won");

    const totalCount = active.length;
    const totals = currencyTotals(active, defaultCurrency);
    const averages = currencyAverages(active, defaultCurrency);

    const stageById = new Map(sortedStages.map((s) => [s.id, s]));
    const weighted = currencyTotals(
      openDeals.flatMap((d) => {
        const stage = stageById.get(d.stage_id);
        if (!stage) return [];
        const prob = computeStageProbability(stage, sortedStages);
        return [{ value: Number(d.value || 0) * prob, currency: d.currency }];
      }),
      defaultCurrency,
    );

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const thisMonth = (d: BoardDeal) => {
      const ts = d.updated_at ?? d.created_at;
      return ts ? new Date(ts) >= monthStart : false;
    };
    const wonThisMonth = deals.filter(
      (d) => d.status === "won" && thisMonth(d),
    ).length;
    const lostThisMonth = deals.filter(
      (d) => d.status === "lost" && thisMonth(d),
    ).length;

    return {
      totalCount,
      totals,
      averages,
      weighted,
      wonThisMonth,
      lostThisMonth,
    };
  }, [deals, sortedStages, defaultCurrency]);

  return (
    <TooltipProvider>
      {/* On a phone the six figures are one row that scrolls sideways,
          so the board starts on the first screen; a grid from sm up. */}
      <div className="flex snap-x gap-3 overflow-x-auto rounded-xl border border-border bg-card/60 p-3 [scrollbar-width:none] sm:grid sm:grid-cols-3 sm:overflow-visible sm:p-4 xl:grid-cols-6 [&::-webkit-scrollbar]:hidden [&>*]:min-w-36 [&>*]:shrink-0 [&>*]:snap-start sm:[&>*]:min-w-0">
        <Metric
          icon={<BarChart3 className="h-4 w-4 text-muted-foreground" />}
          label={t("totalDeals")}
          value={String(stats.totalCount)}
          tooltip={t("totalDealsTooltip")}
          t={t}
        />
        <Metric
          icon={<DollarSign className="h-4 w-4 text-primary" />}
          label={t("pipelineValue")}
          value={formatCurrencyTotals(stats.totals)}
          tooltip={t("pipelineValueTooltip")}
          t={t}
        />
        <Metric
          icon={<Target className="text-info h-4 w-4" />}
          label={t("avgDealSize")}
          value={formatCurrencyTotals(stats.averages)}
          tooltip={t("avgDealSizeTooltip")}
          t={t}
        />
        <Metric
          icon={<TrendingUp className="text-chart-5 h-4 w-4" />}
          label={t("weightedValue")}
          value={formatCurrencyTotals(stats.weighted)}
          tooltip={t("weightedValueTooltip")}
          t={t}
        />
        <Metric
          icon={<Trophy className="h-4 w-4 text-primary" />}
          label={t("wonThisMonth")}
          value={String(stats.wonThisMonth)}
          tooltip={t("wonThisMonthTooltip")}
          t={t}
        />
        <Metric
          icon={<XCircle className="text-destructive h-4 w-4" />}
          label={t("lostThisMonth")}
          value={String(stats.lostThisMonth)}
          tooltip={t("lostThisMonthTooltip")}
          t={t}
        />
      </div>
    </TooltipProvider>
  );
}

function Metric({
  icon,
  label,
  value,
  tooltip,
  t,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  tooltip: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  t: any;
}) {
  return (
    <div className="flex flex-col justify-between rounded-lg border border-border bg-card-2 p-3">
      <div className="flex items-start gap-1.5 text-xs leading-tight font-medium uppercase tracking-wide text-muted-foreground">
        {icon}
        <span>{label}</span>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={t("howCalculated", { label })}
                className="relative ms-auto rounded-sm text-muted-foreground after:absolute after:-inset-2 hover:text-foreground focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            <Info className="h-3 w-3" />
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-xs text-start">
            {tooltip}
          </TooltipContent>
        </Tooltip>
      </div>
      <p className="mt-2 text-base font-semibold text-foreground tabular-nums">{value}</p>
    </div>
  );
}
