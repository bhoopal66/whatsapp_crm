'use client';

/**
 * Settings → Staff alerts: what the morning brief may do by itself (458).
 * Three switches, each with its own daily cap, read and saved through
 * morning_brief_agent_settings_get / _save (owners and admins). All off
 * until an admin turns one on.
 */
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Bot } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useAuth } from '@/hooks/use-auth';
import {
  AGENT_BOUNDS,
  HOLDING_TEXT_MAX,
  agentSaveArgs,
  invalidAgentFields,
  type AgentSettings,
} from '@/lib/morning-brief/agent-settings';
import { createClient } from '@/lib/supabase/client';

const pick = (s: AgentSettings): AgentSettings => ({
  reply_approve: s.reply_approve,
  reply_cap: s.reply_cap,
  internal_work: s.internal_work,
  internal_cap: s.internal_cap,
  holding_reply: s.holding_reply,
  holding_minutes: s.holding_minutes,
  holding_cap: s.holding_cap,
  holding_text: s.holding_text ?? '',
});

const readSettings = async (): Promise<AgentSettings | null> => {
  const { data, error } = await createClient().rpc(
    'morning_brief_agent_settings_get'
  );
  return error ? null : pick(data as AgentSettings);
};

type NumberKey = keyof typeof AGENT_BOUNDS;

export function MorningBriefAgentCard() {
  const t = useTranslations('StaffAlerts.morningBriefAgent');
  const { accountId } = useAuth();
  const [saved, setSaved] = useState<AgentSettings | null>(null);
  const [draft, setDraft] = useState<AgentSettings | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    void readSettings().then((s) => {
      if (!live) return;
      setFailed(!s);
      if (s) {
        setSaved(s);
        setDraft(s);
      }
    });
    return () => {
      live = false;
    };
  }, [accountId, attempt]);

  if (failed)
    return (
      <div className="bg-card flex flex-wrap items-center gap-3 rounded-lg border p-4 text-sm">
        <p className="text-destructive">{t('loadFailed')}</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setAttempt((n) => n + 1)}
        >
          {t('retry')}
        </Button>
      </div>
    );
  if (!saved || !draft) return null;

  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  const invalid = invalidAgentFields(draft);

  const save = async () => {
    setBusy(true);
    const { data, error } = await createClient().rpc(
      'morning_brief_agent_settings_save',
      agentSaveArgs(draft)
    );
    setBusy(false);
    if (error) {
      toast.error(t('saveFailed'));
      return;
    }
    const next = pick(data as AgentSettings);
    setSaved(next);
    setDraft(next);
    toast.success(t('saved'));
  };

  const numberField = (key: NumberKey, label: string, disabled: boolean) => {
    const [min, max] = AGENT_BOUNDS[key];
    const id = `morning-brief-agent-${key}`;
    return (
      <div className="flex flex-col gap-1">
        <Label htmlFor={id}>{label}</Label>
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          disabled={disabled}
          value={Number.isNaN(draft[key]) ? '' : draft[key]}
          onChange={(e) =>
            setDraft({ ...draft, [key]: e.target.valueAsNumber })
          }
          aria-invalid={invalid.includes(key)}
          className="w-28"
        />
        {invalid.includes(key) && (
          <p className="text-destructive text-xs">{t('range', { min, max })}</p>
        )}
      </div>
    );
  };

  const row = (
    flag: 'reply_approve' | 'internal_work' | 'holding_reply',
    name: 'reply' | 'internal' | 'holding',
    children: React.ReactNode
  ) => (
    <div className="flex flex-col gap-3 border-t pt-3">
      <div className="flex items-start gap-3">
        <div className="flex-1">
          <p className="text-sm font-medium">{t(`${name}.title`)}</p>
          <p className="text-muted-foreground text-xs">{t(`${name}.help`)}</p>
        </div>
        <Switch
          checked={draft[flag]}
          onCheckedChange={(on) => setDraft({ ...draft, [flag]: on })}
          aria-label={t(`${name}.title`)}
        />
      </div>
      <div className="flex flex-wrap items-start gap-3">{children}</div>
    </div>
  );

  return (
    <section
      className="bg-card flex flex-col gap-3 rounded-lg border p-4"
      aria-labelledby="morning-brief-agent-settings"
    >
      <div className="flex items-start gap-3">
        <Bot className="text-primary mt-0.5 size-5 shrink-0" aria-hidden />
        <div className="flex-1">
          <h3
            id="morning-brief-agent-settings"
            className="text-sm font-semibold"
          >
            {t('title')}
          </h3>
          <p className="text-muted-foreground text-xs">{t('help')}</p>
        </div>
        <Button
          size="sm"
          disabled={!changed || invalid.length > 0 || busy}
          onClick={save}
        >
          {t('save')}
        </Button>
      </div>
      {row(
        'reply_approve',
        'reply',
        numberField('reply_cap', t('reply.cap'), !draft.reply_approve)
      )}
      {row(
        'internal_work',
        'internal',
        numberField('internal_cap', t('internal.cap'), !draft.internal_work)
      )}
      {row(
        'holding_reply',
        'holding',
        <>
          {numberField(
            'holding_minutes',
            t('holding.minutes'),
            !draft.holding_reply
          )}
          {numberField('holding_cap', t('holding.cap'), !draft.holding_reply)}
          <div className="flex min-w-60 flex-1 flex-col gap-1">
            <Label htmlFor="morning-brief-agent-holding-text">
              {t('holding.text')}
            </Label>
            <Textarea
              id="morning-brief-agent-holding-text"
              rows={2}
              maxLength={HOLDING_TEXT_MAX}
              disabled={!draft.holding_reply}
              placeholder={t('holding.textDefault')}
              value={draft.holding_text ?? ''}
              onChange={(e) =>
                setDraft({ ...draft, holding_text: e.target.value })
              }
            />
          </div>
        </>
      )}
    </section>
  );
}
