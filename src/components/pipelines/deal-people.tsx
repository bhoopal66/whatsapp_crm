'use client';

// ============================================================
// The people on a deal and their roles (migration 474), in the deal
// form: the contacts listed with a role each, a role that can change, a
// row that can go, and a contact picker to add one more.
//
// Reads and writes go through the person's own row rules: whoever sees
// the deal sees its people; agents and up change them. Mounted beside
// the deal form's fields, so every button is type="button".
// ============================================================

import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Loader2, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { FailedLine } from '@/components/contacts/customer/failed-line';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import {
  DEAL_CONTACT_ROLES,
  isDealContactRole,
  type DealContactRole,
} from '@/lib/pipelines/deal-contacts';
import { createClient } from '@/lib/supabase/client';
import { ContactPicker, type ContactOption } from './contact-picker';

type Person = {
  contact_id: string;
  role: DealContactRole;
  contact: { name: string | null; phone: string | null } | null;
};

const SELECT_CLASS =
  'border-input bg-card dark:bg-input/30 text-foreground focus:border-primary h-8 rounded-lg border px-2 text-xs outline-none';

export function DealPeople({
  dealId,
  frame,
}: {
  dealId: string;
  frame: (title: string, body: React.ReactNode) => React.ReactNode;
}) {
  const t = useTranslations('Pipelines.people');
  const { accountId, profile } = useAuth();
  const supabase = useMemo(() => createClient(), []);
  const role = profile?.account_role ?? null;
  const canEdit = !!role && hasMinRole(role, 'agent');

  const [rows, setRows] = useState<Person[] | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState<ContactOption | null>(null);
  const [addRole, setAddRole] = useState<DealContactRole>('decision_maker');

  useEffect(() => {
    let live = true;
    void supabase
      .from('deal_contacts')
      .select('contact_id, role, contact:contacts(name, phone)')
      .eq('deal_id', dealId)
      .order('created_at', { ascending: true })
      .then(({ data, error }) => {
        if (!live) return;
        if (error) setRows('failed');
        else
          setRows(
            ((data ?? []) as unknown as Person[]).filter((p) =>
              isDealContactRole(p.role)
            )
          );
      });
    return () => {
      live = false;
    };
  }, [supabase, dealId, attempt]);

  const reload = () => setAttempt((n) => n + 1);

  const add = async () => {
    if (!adding || !accountId || busy) return;
    setBusy('add');
    const { error } = await supabase.from('deal_contacts').insert({
      deal_id: dealId,
      contact_id: adding.id,
      account_id: accountId,
      role: addRole,
    });
    setBusy(null);
    if (error) {
      toast.error(error.code === '23505' ? t('alreadyOn') : t('saveFailed'));
      return;
    }
    setAdding(null);
    reload();
  };

  const changeRole = async (contactId: string, next: DealContactRole) => {
    setBusy(contactId);
    const { data, error } = await supabase
      .from('deal_contacts')
      .update({ role: next })
      .eq('deal_id', dealId)
      .eq('contact_id', contactId)
      .select('contact_id');
    setBusy(null);
    if (error || !data?.length) toast.error(t('saveFailed'));
    reload();
  };

  const remove = async (contactId: string) => {
    setBusy(contactId);
    const { data, error } = await supabase
      .from('deal_contacts')
      .delete()
      .eq('deal_id', dealId)
      .eq('contact_id', contactId)
      .select('contact_id');
    setBusy(null);
    if (error || !data?.length) toast.error(t('saveFailed'));
    reload();
  };

  const roleOptions = DEAL_CONTACT_ROLES.map((r) => (
    <option key={r} value={r}>
      {t(`roles.${r}`)}
    </option>
  ));

  const body = (
    <div className="space-y-2">
      {rows === null ? (
        <div className="bg-muted h-8 animate-pulse rounded" aria-hidden />
      ) : rows === 'failed' ? (
        <FailedLine
          onRetry={() => {
            setRows(null);
            reload();
          }}
        />
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('empty')}</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((p) => (
            <li
              key={p.contact_id}
              className="border-border bg-card-2 flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-sm"
            >
              <span className="min-w-0 flex-1 truncate">
                {p.contact?.name || p.contact?.phone || t('unknownContact')}
              </span>
              <select
                aria-label={t('roleFor', {
                  name: p.contact?.name || p.contact?.phone || '',
                })}
                value={p.role}
                disabled={!canEdit || busy === p.contact_id}
                onChange={(e) =>
                  isDealContactRole(e.target.value) &&
                  void changeRole(p.contact_id, e.target.value)
                }
                className={SELECT_CLASS}
              >
                {roleOptions}
              </select>
              {canEdit && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('remove', {
                    name: p.contact?.name || p.contact?.phone || '',
                  })}
                  disabled={busy === p.contact_id}
                  onClick={() => void remove(p.contact_id)}
                >
                  {busy === p.contact_id ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <X className="h-3.5 w-3.5" />
                  )}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <div className="grid gap-2">
          <ContactPicker
            selected={adding}
            onChange={setAdding}
            placeholder={t('addPlaceholder')}
          />
          {adding && (
            <div className="flex items-center gap-2">
              <select
                aria-label={t('newRole')}
                value={addRole}
                onChange={(e) =>
                  isDealContactRole(e.target.value) &&
                  setAddRole(e.target.value)
                }
                className={`${SELECT_CLASS} flex-1`}
              >
                {roleOptions}
              </select>
              <Button
                type="button"
                size="sm"
                disabled={busy === 'add'}
                onClick={() => void add()}
              >
                {busy === 'add' && (
                  <Loader2 className="me-1 h-3.5 w-3.5 animate-spin" />
                )}
                {t('add')}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );

  return <>{frame(t('title'), body)}</>;
}
