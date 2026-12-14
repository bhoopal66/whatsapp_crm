'use client';

// Settings → AI → Agent tools (428, docs/agents/agent-work.md): each
// agent tool's level in this workspace, its track record over the raise
// window and why "Do it and report" is or is not on offer. Owners
// (Superadmin) and admins only: the tab is an EDITOR_TAB and both API
// routes require admin. Lowering is always allowed; raising to 'auto' is
// offered only when the record meets the rule, and the database checks
// it again (agent_tool_trust_set). Above the tools, the case agents'
// on/off switches (430, `AgentSwitchesCard`).

import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';

import { ErrorState } from '@/components/dashboard/error-state';
import { AgentSwitchesCard } from '@/components/settings/agent-switches-card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  isTrustLevel,
  TRUST_LEVELS,
  type TrustLevel,
} from '@/lib/agent-work/trust';
import { percent, type RaiseBlock } from '@/lib/agent-work/view';

interface ToolRow {
  name: string;
  surface: string;
  queueExecutable: boolean;
  level: TrustLevel;
  decided: number;
  approved: number;
  approvedRatio: number | null;
  raiseBlock: RaiseBlock | null;
}

interface Loaded {
  rule: { minDecided: number; minApprovedRatio: number; windowDays: number };
  truncated: boolean;
  tools: ToolRow[];
}

const SAVE_ERRORS = new Set([
  'UNKNOWN_TOOL',
  'AGENT_TRUST_INVALID',
  'AGENT_TRUST_ROLE',
  'AGENT_TRUST_NEVER_AUTO',
  'AGENT_TRUST_TRACK_RECORD',
]);

export function AgentToolsSettings() {
  const t = useTranslations('AgentTools');
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [saving, setSaving] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<{
    tool: string;
    code: string;
  } | null>(null);
  const reload = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const res = await fetch('/api/agent-work/trust', { cache: 'no-store' });
        if (!live) return;
        if (!res.ok) {
          setError(res.status === 403 ? t('noAccess') : t('loadFailed'));
          return;
        }
        const body = (await res.json()) as Loaded;
        if (!live) return;
        setError(null);
        setData(body);
      } catch {
        if (live) setError(t('loadFailed'));
      }
    })();
    return () => {
      live = false;
    };
  }, [version, t]);

  const save = async (tool: string, level: TrustLevel) => {
    setSaving(tool);
    setSaveError(null);
    try {
      const res = await fetch('/api/agent-work/trust', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool, level }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { code?: string };
        setSaveError({
          tool,
          code: body.code && SAVE_ERRORS.has(body.code) ? body.code : 'FAILED',
        });
      }
    } catch {
      setSaveError({ tool, code: 'FAILED' });
    }
    setSaving(null);
    reload();
  };

  if (error) return <ErrorState message={error} onRetry={reload} />;
  if (!data)
    return (
      <div className="text-muted-foreground flex items-center justify-center py-16 text-sm">
        <Loader2 className="me-2 h-4 w-4 animate-spin" /> {t('loading')}
      </div>
    );

  const rule = {
    min: data.rule.minDecided,
    days: data.rule.windowDays,
    rate: Math.round(data.rule.minApprovedRatio * 100),
  };
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h2 className="text-base font-semibold">{t('title')}</h2>
        <p className="text-muted-foreground text-sm">{t('intro')}</p>
        <p className="text-muted-foreground text-sm">{t('rule', rule)}</p>
        <p className="text-muted-foreground text-sm">{t('autoNote')}</p>
        {data.truncated ? (
          <p className="text-warning text-sm">{t('truncated')}</p>
        ) : null}
      </div>
      <AgentSwitchesCard />
      <ul className="bg-card divide-y rounded-lg border">
        {data.tools.map((tool) => {
          const rate = percent(tool.approvedRatio);
          const autoOpen = tool.raiseBlock === null || tool.level === 'auto';
          return (
            <li
              key={tool.name}
              className="flex flex-wrap items-start gap-3 px-3 py-2.5"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-mono text-sm">{tool.name}</p>
                <p className="text-muted-foreground text-xs">
                  {t(`surface.${tool.surface}`)}
                  {tool.queueExecutable ? ` · ${t('runsOnApproval')}` : null}
                </p>
                <p className="text-muted-foreground text-xs">
                  {t('record', { decided: tool.decided, days: rule.days })}
                  {rate !== null ? ` · ${t('approvalRate', { rate })}` : null}
                </p>
                {tool.raiseBlock ? (
                  <p className="text-muted-foreground text-xs">
                    <BlockText block={tool.raiseBlock} rate={rule.rate} />
                  </p>
                ) : null}
                {saveError?.tool === tool.name ? (
                  <p className="text-destructive text-xs" role="alert">
                    {t(`errors.${saveError.code}`)}
                  </p>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                {saving === tool.name ? (
                  <Loader2 className="text-muted-foreground h-4 w-4 animate-spin" />
                ) : null}
                <Select
                  value={tool.level}
                  onValueChange={(v) => {
                    if (isTrustLevel(v) && v !== tool.level)
                      void save(tool.name, v);
                  }}
                  disabled={saving !== null}
                >
                  <SelectTrigger
                    className="w-48"
                    aria-label={t('levelFor', { tool: tool.name })}
                  >
                    <SelectValue>{t(`level.${tool.level}`)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {TRUST_LEVELS.map((level) => (
                      <SelectItem
                        key={level}
                        value={level}
                        disabled={level === 'auto' && !autoOpen}
                      >
                        {t(`level.${level}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function BlockText({ block, rate }: { block: RaiseBlock; rate: number }) {
  const t = useTranslations('AgentTools');
  switch (block.why) {
    case 'never':
      return <>{t('block.never')}</>;
    case 'role':
      return <>{t('block.role')}</>;
    case 'track_record':
      return (
        <>
          {block.needDecided > 0
            ? t('block.needDecided', { n: block.needDecided })
            : null}
          {block.needDecided > 0 && block.rateTooLow ? ' ' : null}
          {block.rateTooLow ? t('block.rateTooLow', { rate }) : null}
        </>
      );
  }
}
