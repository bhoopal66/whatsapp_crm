'use client';

// The customer page's WhatsApp history card (migration 400): the imports
// of this customer's chat from a phone backup, the viewer, and for owners
// and admins the import dialog and the exports. GET …/wa-history reads
// with the caller's RLS client, so viewing follows what the API returns;
// the role check here only hides the import and export controls.

import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Download, History, Share2, Upload } from 'lucide-react';

import { SideCard } from '@/components/contacts/customer/customer-cards';
import { FailedLine } from '@/components/contacts/customer/failed-line';
import { ShareDialog } from '@/components/chat/share-to-chat-dialog';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { useChatPermissions } from '@/hooks/use-chat-permissions';
import { canImportWhatsAppHistory } from '@/lib/auth/roles';
import { shareWaHistory } from '@/lib/chat/api';
import { canShareToTeamChat } from '@/lib/chat/share';
import {
  WA_HISTORY_POLL_MS,
  errorMessageKey,
  importStatus,
  shouldPoll,
  statusTone,
  waHistoryUrls,
} from '@/lib/wa-history/ui';
import { cn } from '@/lib/utils';

import { ImportDialog } from './import-dialog';
import { HistoryViewer } from './history-viewer';

export interface ImportRow {
  id: string;
  status: string;
  source: string;
  error_code: string | null;
  message_count: number;
  inserted_count: number;
  duplicate_count: number;
  media_count: number;
  media_missing_count: number;
  chat_name: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface Loaded {
  imports: ImportRow[];
  canImport: boolean;
  extractorConfigured: boolean;
}

function parseList(raw: unknown): Loaded | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<Loaded>;
  if (!Array.isArray(r.imports)) return null;
  return {
    imports: r.imports,
    canImport: r.canImport === true,
    extractorConfigured: r.extractorConfigured === true,
  };
}

export function WaHistoryCard({ contactId }: { contactId: string }) {
  const t = useTranslations('WaHistory');
  const locale = useLocale();
  const { accountRole } = useAuth();
  const { permissions } = useChatPermissions();
  const [data, setData] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [importing, setImporting] = useState(false);
  const [viewing, setViewing] = useState(false);
  const [sharing, setSharing] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void fetch(waHistoryUrls.list(contactId), { cache: 'no-store' })
      .then(async (r) => {
        if (!live) return;
        const parsed = r.ok
          ? parseList(await r.json().catch(() => null))
          : null;
        if (!live) return;
        if (!parsed) return setFailed(true);
        setFailed(false);
        setData(parsed);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [contactId, reload]);

  // While an import is queued or running, read the list again every 5 s.
  const polling = shouldPoll(data?.imports ?? null);
  useEffect(() => {
    if (!polling) return;
    const id = setTimeout(() => setReload((n) => n + 1), WA_HISTORY_POLL_MS);
    return () => clearTimeout(id);
  }, [polling, data]);

  const refresh = useCallback(() => setReload((n) => n + 1), []);

  const when = (iso: string | null) => {
    if (!iso) return '';
    const d = new Date(iso);
    return Number.isNaN(d.getTime())
      ? ''
      : d.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  };

  const canManage =
    !!data?.canImport && !!accountRole && canImportWhatsAppHistory(accountRole);
  const canShare =
    canShareToTeamChat(accountRole) && !!permissions.can.share_cards;
  const hasDone = !!data?.imports.some((i) => i.status === 'done');

  return (
    <SideCard
      title={t('title')}
      action={
        hasDone ? (
          <Button size="xs" variant="ghost" onClick={() => setViewing(true)}>
            <History className="size-3" aria-hidden />
            {t('view')}
          </Button>
        ) : null
      }
    >
      {failed ? (
        <FailedLine onRetry={refresh} />
      ) : data === null ? (
        <div className="bg-muted h-10 animate-pulse rounded" aria-hidden />
      ) : (
        <div className="space-y-3">
          {data.imports.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('empty')}</p>
          ) : (
            <ul className="space-y-2">
              {data.imports.map((i) => {
                const status = importStatus(i.status);
                return (
                  <li
                    key={i.id}
                    className="bg-card-2 border-border space-y-1 rounded-md border p-2 text-sm"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium',
                          statusTone(status)
                        )}
                      >
                        {t(`status.${status}`)}
                      </span>
                      <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
                        {when(i.finished_at ?? i.started_at ?? i.created_at)}
                      </span>
                      {status === 'done' && canShare && (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t('share')}
                          title={t('share')}
                          onClick={() => setSharing(i.id)}
                        >
                          <Share2 className="text-muted-foreground" />
                        </Button>
                      )}
                    </div>
                    {i.chat_name && (
                      <p className="truncate font-medium">{i.chat_name}</p>
                    )}
                    {status === 'done' && (
                      <p className="text-muted-foreground text-xs">
                        {t('counts', {
                          messages: i.message_count,
                          inserted: i.inserted_count,
                          duplicates: i.duplicate_count,
                        })}
                        {' · '}
                        {t('mediaCounts', {
                          media: i.media_count,
                          missing: i.media_missing_count,
                        })}
                      </p>
                    )}
                    {status === 'failed' && (
                      <p className="text-destructive text-xs">
                        {t(`errors.${errorMessageKey(i.error_code)}`)}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {canManage && (
            <div className="flex flex-wrap gap-2">
              {data.extractorConfigured ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={polling}
                  onClick={() => setImporting(true)}
                >
                  <Upload className="size-3.5" aria-hidden />
                  {t('import')}
                </Button>
              ) : (
                <div className="space-y-1">
                  <Button size="sm" variant="outline" disabled>
                    <Upload className="size-3.5" aria-hidden />
                    {t('import')}
                  </Button>
                  <p className="text-muted-foreground text-xs">
                    {t('notConfigured')}
                  </p>
                </div>
              )}
              {hasDone && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    render={
                      <a
                        href={waHistoryUrls.export(contactId, 'json')}
                        download
                      />
                    }
                    nativeButton={false}
                  >
                    <Download className="size-3.5" aria-hidden />
                    {t('exportJson')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    render={
                      <a
                        href={waHistoryUrls.export(contactId, 'csv')}
                        download
                      />
                    }
                    nativeButton={false}
                  >
                    <Download className="size-3.5" aria-hidden />
                    {t('exportCsv')}
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      )}
      {importing && (
        <ImportDialog
          contactId={contactId}
          onClose={() => setImporting(false)}
          onStarted={refresh}
        />
      )}
      {viewing && (
        <HistoryViewer
          contactId={contactId}
          onClose={() => setViewing(false)}
        />
      )}
      {sharing && (
        <ShareDialog
          title={t('shareTitle')}
          description={t('shareDescription')}
          defaultBody={t('shareDefaultBody')}
          submit={(sb, channelId, body, clientId) =>
            shareWaHistory(sb, { channelId, importId: sharing, body, clientId })
          }
          onClose={() => setSharing(null)}
        />
      )}
    </SideCard>
  );
}
