'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { useManagerNumbersToast } from '@/components/groups/manager-numbers-toast';
import { ManagersPicker } from '@/components/groups/managers-picker';
import { useWorkspaceMembers } from '@/components/meetings/use-workspace-members';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { managerChoices, pickableManagers } from '@/lib/groups/ui';
import { reasonKey, refusalCode } from '@/lib/groups/group-page';
import {
  baseManagers,
  managerSaveBody,
  managersEdited,
} from '@/lib/groups/manager-set';
import type { ManagerNumbersReport } from '@/lib/groups/manager-numbers';

import type { GroupTabProps } from '../group-page';

interface Manager {
  userId: string;
  name: string;
  isCreator: boolean;
}

/** The Managers tab: who works this group alongside its creator. */
export function ManagersTab({ groupId, detail, reload }: GroupTabProps) {
  const t = useTranslations('Groups.page');
  const m = useTranslations('Groups.page.managersTab');
  const toastNumbers = useManagerNumbersToast();
  const { user, accountRole } = useAuth();
  const { members } = useWorkspaceMembers();
  const url = `/api/whatsapp/groups/${encodeURIComponent(groupId)}/managers`;
  const [managers, setManagers] = useState<Manager[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const creatorId = detail.group.created_by;
  // The creator keeps the editor only while they can still manage the group.
  const editable =
    detail.canManage &&
    ((!!accountRole && canEditSettings(accountRole)) || creatorId === user?.id);

  const apply = (list: Manager[]) => {
    setManagers(list);
    setFailed(false);
    setSelected(baseManagers(list));
  };

  const dirty = managersEdited(managers ?? [], selected);
  // Who manages the group may change behind this tab (a colleague's save, a
  // member whose number is staff's): read again, but never under an edit.
  const managerKey = detail.managers
    .map((x) => x.user_id)
    .sort()
    .join();

  useEffect(() => {
    if (dirty) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error(String(res.status));
        const json = (await res.json()) as { managers: Manager[] };
        if (!cancelled) apply(json.managers);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url, managerKey, dirty]);

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(managerSaveBody(managers ?? [], selected)),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        toast.error(t(`reasons.${reasonKey(refusalCode(body))}`));
        return;
      }
      const json = (await res.json().catch(() => null)) as {
        managers?: Manager[];
        numbers?: ManagerNumbersReport;
      } | null;
      if (json?.managers) apply(json.managers);
      toast.success(m('saved'));
      toastNumbers(json?.numbers);
      void reload();
    } catch {
      toast.error(t('reasons.unknown'));
    } finally {
      setSaving(false);
    }
  };

  if (failed && !managers) {
    return (
      <p className="text-muted-foreground p-2 text-sm">{m('loadFailed')}</p>
    );
  }
  if (!managers) {
    return <div className="bg-muted h-24 animate-pulse rounded-lg" aria-busy />;
  }

  const staff = managerChoices(
    pickableManagers(members, creatorId),
    managers,
    m('unnamed')
  );

  return (
    <div className="max-w-xl space-y-4">
      <p className="text-muted-foreground text-sm">{m('about')}</p>
      <ul className="divide-border border-border divide-y rounded-lg border">
        {managers.map((x) => (
          <li key={x.userId} className="flex items-center gap-2 px-3 py-2">
            <span className="min-w-0 flex-1 truncate text-sm">
              {x.name || m('unnamed')}
            </span>
            {x.isCreator && <Badge variant="secondary">{m('creator')}</Badge>}
          </li>
        ))}
      </ul>
      {editable ? (
        <>
          <ManagersPicker
            staff={staff}
            selected={selected}
            onChange={setSelected}
          />
          <p className="text-muted-foreground text-xs">{m('creatorKept')}</p>
          <Button disabled={!dirty || saving} onClick={() => void save()}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            {m('save')}
          </Button>
        </>
      ) : null}
    </div>
  );
}
