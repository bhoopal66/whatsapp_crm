'use client';

/**
 * Settings → Staff alerts: the morning brief (453). One switch and the
 * send time, read and saved through morning_brief_settings_get / _save
 * (owners and admins of the active workspace). Off until switched on.
 */
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Sunrise } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { leaderTimeAfterSend } from '@/lib/morning-brief/settings';
import { createClient } from '@/lib/supabase/client';

interface Settings {
  enabled: boolean;
  send_time: string;
  leader_alert: boolean;
  leader_time: string;
  time_zone: string;
  /** 460: read and saved through morning_brief_evening_get / _save. */
  evening_tasks: boolean;
  evening_time: string;
}

interface Draft {
  enabled: boolean;
  time: string;
  leader: boolean;
  leaderTime: string;
  evening: boolean;
  eveningTime: string;
}

const toDraft = (s: Settings): Draft => ({
  enabled: s.enabled,
  time: s.send_time,
  leader: s.leader_alert,
  leaderTime: s.leader_time,
  evening: s.evening_tasks,
  eveningTime: s.evening_time,
});

const readSettings = async (): Promise<Settings | null> => {
  const db = createClient();
  const [main, evening] = await Promise.all([
    db.rpc('morning_brief_settings_get'),
    db.rpc('morning_brief_evening_get'),
  ]);
  if (main.error || evening.error) return null;
  return { ...(main.data as Settings), ...(evening.data as Settings) };
};

/** 453's CHECK: 05:00 to 12:00, whole minutes. */
export function validSendTime(value: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(value)) return false;
  return value >= '05:00' && value <= '12:00';
}

/** 453's CHECK: after the send time, by 20:00, whole minutes. */
export function validLeaderTime(value: string, sendTime: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(value)) return false;
  return value > sendTime && value <= '20:00';
}

/** 460's CHECK: 12:00 to 22:00, whole minutes. */
export function validEveningTime(value: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(value)) return false;
  return value >= '12:00' && value <= '22:00';
}

export function MorningBriefCard() {
  const t = useTranslations('StaffAlerts.morningBrief');
  const { accountId } = useAuth();
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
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
        setDraft(toDraft(s));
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

  const changed = JSON.stringify(draft) !== JSON.stringify(toDraft(saved));
  const timeOk = validSendTime(draft.time);
  const leaderTimeOk = validLeaderTime(draft.leaderTime, draft.time);
  const eveningTimeOk = validEveningTime(draft.eveningTime);

  const save = async () => {
    setBusy(true);
    const db = createClient();
    const main = await db.rpc('morning_brief_settings_save', {
      p_enabled: draft.enabled,
      p_send_time: draft.time,
      p_leader_alert: draft.leader,
      p_leader_time: draft.leaderTime,
    });
    if (main.error) {
      setBusy(false);
      toast.error(t('saveFailed'));
      return;
    }
    // This part is saved now, whatever the evening's part answers: the
    // screen must not show the brief as off while it is on.
    const mainSaved = { ...saved, ...(main.data as Settings) };
    setSaved(mainSaved);
    const evening = await db.rpc('morning_brief_evening_save', {
      p_evening_tasks: draft.evening,
      p_evening_time: draft.eveningTime,
    });
    setBusy(false);
    if (evening.error) {
      toast.error(t('eveningSaveFailed'));
      return;
    }
    const next = { ...mainSaved, ...(evening.data as Settings) };
    setSaved(next);
    setDraft(toDraft(next));
    toast.success(t('saved'));
  };

  return (
    <section
      className="bg-card flex flex-col gap-3 rounded-lg border p-4"
      aria-labelledby="morning-brief-settings"
    >
      <div className="flex items-start gap-3">
        <Sunrise className="text-primary mt-0.5 size-5 shrink-0" aria-hidden />
        <div className="flex-1">
          <h3 id="morning-brief-settings" className="text-sm font-semibold">
            {t('title')}
          </h3>
          <p className="text-muted-foreground text-xs">{t('help')}</p>
        </div>
        <Switch
          checked={draft.enabled}
          onCheckedChange={(on) => setDraft({ ...draft, enabled: on })}
          aria-label={t('switch')}
        />
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <Label htmlFor="morning-brief-time">{t('time')}</Label>
          <Input
            id="morning-brief-time"
            type="time"
            step={60}
            min="05:00"
            max="12:00"
            value={draft.time}
            onChange={(e) =>
              setDraft({
                ...draft,
                time: e.target.value,
                // 453: the leader time stays after the send time.
                leaderTime: leaderTimeAfterSend(
                  e.target.value,
                  draft.leaderTime
                ),
              })
            }
            className="w-32"
          />
        </div>
        <p className="text-muted-foreground pb-2 text-xs">
          {t('zone', { zone: saved.time_zone })}
        </p>
        <Button
          size="sm"
          className="ms-auto"
          disabled={
            !changed || !timeOk || !leaderTimeOk || !eveningTimeOk || busy
          }
          onClick={save}
        >
          {t('save')}
        </Button>
      </div>
      {!timeOk && <p className="text-destructive text-xs">{t('timeRange')}</p>}
      <div className="flex flex-wrap items-end gap-3 border-t pt-3">
        <div className="flex flex-1 items-start gap-3">
          <div className="flex-1">
            <p className="text-sm font-medium">{t('leaderTitle')}</p>
            <p className="text-muted-foreground text-xs">{t('leaderHelp')}</p>
          </div>
          <Switch
            checked={draft.leader}
            onCheckedChange={(on) => setDraft({ ...draft, leader: on })}
            aria-label={t('leaderSwitch')}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="morning-brief-leader-time">{t('leaderTime')}</Label>
          <Input
            id="morning-brief-leader-time"
            type="time"
            step={60}
            max="20:00"
            disabled={!draft.leader}
            value={draft.leaderTime}
            onChange={(e) => setDraft({ ...draft, leaderTime: e.target.value })}
            className="w-32"
          />
        </div>
      </div>
      {!leaderTimeOk && (
        <p className="text-destructive text-xs">{t('leaderTimeRange')}</p>
      )}
      <div className="flex flex-wrap items-end gap-3 border-t pt-3">
        <div className="flex flex-1 items-start gap-3">
          <div className="flex-1">
            <p className="text-sm font-medium">{t('eveningTitle')}</p>
            <p className="text-muted-foreground text-xs">{t('eveningHelp')}</p>
          </div>
          <Switch
            checked={draft.evening}
            onCheckedChange={(on) => setDraft({ ...draft, evening: on })}
            aria-label={t('eveningSwitch')}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="morning-brief-evening-time">{t('eveningTime')}</Label>
          <Input
            id="morning-brief-evening-time"
            type="time"
            step={60}
            min="12:00"
            max="22:00"
            disabled={!draft.evening}
            value={draft.eveningTime}
            onChange={(e) =>
              setDraft({ ...draft, eveningTime: e.target.value })
            }
            className="w-32"
          />
        </div>
      </div>
      {!eveningTimeOk && (
        <p className="text-destructive text-xs">{t('eveningTimeRange')}</p>
      )}
    </section>
  );
}
