'use client';

/**
 * Case agent switches (migration 431, docs/agents/agent-work.md): one
 * on/off switch per case agent for this workspace. An agent with no
 * stored row is on; it only ever proposes, for a person to approve.
 * Reads `agent_settings` through RLS and writes only through
 * `agent_set_enabled` (owners and admins of the active workspace).
 */
import { useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import {
  AGENT_KEYS,
  SLA_RISK_SHARE,
  SUMMARY_MIN_MESSAGES,
  switchesFromRows,
  type AgentKey,
  type AgentSwitches,
} from '@/lib/agent-work/agents/keys';
import { createClient } from '@/lib/supabase/client';

/** The share of an SLA timer's budget below which sla_risk proposes, as a percent. */
const SLA_RISK_PERCENT = Math.round(SLA_RISK_SHARE * 100);

export function AgentSwitchesCard() {
  const t = useTranslations('AgentTools.agents');
  const id = useId();
  const { accountId } = useAuth();
  const canEdit = useCan('edit-settings');
  const [switches, setSwitches] = useState<AgentSwitches | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState<AgentKey | null>(null);
  // Retry bumps `attempt`; the effect sets state only in the query's
  // callback, never synchronously.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    createClient()
      .from('agent_settings')
      .select('agent, enabled')
      .eq('account_id', accountId)
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('[AgentSwitchesCard] load error:', error);
          setSwitches(null);
          setFailed(true);
          return;
        }
        setSwitches(switchesFromRows(data));
        setFailed(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, attempt]);

  if (failed)
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 text-sm">
          <p className="text-destructive">{t('loadFailed')}</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setAttempt((a) => a + 1)}
          >
            {t('retry')}
          </Button>
        </CardContent>
      </Card>
    );
  if (!switches) return null;

  const change = async (agent: AgentKey, enabled: boolean) => {
    setSaving(agent);
    const { error } = await createClient().rpc('agent_set_enabled', {
      p_agent: agent,
      p_enabled: enabled,
    });
    setSaving(null);
    if (error) {
      console.error('[AgentSwitchesCard] save error:', error);
      toast.error(t('saveFailed'));
      return;
    }
    setSwitches((s) => s && { ...s, [agent]: enabled });
    toast.success(enabled ? t('turnedOn') : t('turnedOff'));
  };

  return (
    <Card>
      <CardContent className="space-y-4 text-sm">
        <div>
          <h3 className="text-foreground text-sm font-semibold">
            {t('title')}
          </h3>
          <p className="text-muted-foreground">{t('hint')}</p>
        </div>
        {AGENT_KEYS.map((agent) => (
          <div key={agent} className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <Label htmlFor={`${id}-${agent}`}>{t(`${agent}.label`)}</Label>
              <p className="text-muted-foreground text-xs">
                {t(`${agent}.hint`, {
                  percent: SLA_RISK_PERCENT,
                  count: SUMMARY_MIN_MESSAGES,
                })}
              </p>
            </div>
            <Switch
              id={`${id}-${agent}`}
              checked={switches[agent]}
              disabled={!canEdit || saving !== null}
              onCheckedChange={(v) => void change(agent, !!v)}
            />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
