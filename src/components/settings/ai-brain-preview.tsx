'use client';

import type { ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { AlertTriangle, ArrowRight, Loader2 } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import type { BotField, BrainPreview } from '@/lib/brain-sync/types';
import {
  blockingMessage,
  describeBotValue,
  shortHash,
} from '@/lib/brain-sync/view';

/** A wrapping row of small labels (keywords, bank codes). */
export function ChipList({ items, empty }: { items: string[]; empty: string }) {
  if (items.length === 0) {
    return <span className="text-muted-foreground text-sm">{empty}</span>;
  }
  return (
    <span className="flex flex-wrap gap-1">
      {items.map((item, i) => (
        <Badge key={`${item}-${i}`} variant="outline" dir="auto">
          {item}
        </Badge>
      ))}
    </span>
  );
}

function BotValue({
  field,
  value,
  side,
}: {
  field: BotField;
  value: unknown;
  side: 'from' | 'to';
}) {
  const t = useTranslations('AiBrain.preview');
  const view = describeBotValue(field, value);
  switch (view.kind) {
    case 'unset':
      return (
        <span className="text-muted-foreground text-sm italic">
          {t('notSet')}
        </span>
      );
    case 'bool':
      return <Badge variant="secondary">{view.on ? t('on') : t('off')}</Badge>;
    case 'chips':
      return <ChipList items={view.items} empty={t('noKeywords')} />;
    case 'text':
      return (
        <span dir="auto" className="text-sm break-words whitespace-pre-wrap">
          {view.text}
        </span>
      );
    case 'long':
      return (
        <details className="border-border bg-card-2 w-full rounded-md border">
          <summary className="cursor-pointer px-3 py-2 text-sm font-medium">
            {side === 'from' ? t('promptFrom') : t('promptTo')}
            <span className="text-muted-foreground ms-2 font-normal">
              {t('chars', { count: view.chars })}
            </span>
          </summary>
          <pre
            dir="auto"
            className="max-h-80 overflow-auto px-3 pb-3 font-sans text-sm break-words whitespace-pre-wrap"
          >
            {view.text}
          </pre>
        </details>
      );
  }
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h4 className="text-sm font-semibold">{title}</h4>
      {children}
    </section>
  );
}

function ItemList({
  label,
  items,
}: {
  label: string;
  items: { id: string; text: string; badge?: ReactNode }[];
}) {
  const format = useFormatter();
  if (items.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="text-muted-foreground text-xs font-medium">
        {label} ({format.number(items.length)})
      </p>
      <ul className="space-y-1">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-2">
            <code className="bg-card-2 rounded px-1 text-xs">{item.id}</code>
            <span dir="auto" className="min-w-0 text-sm break-words">
              {item.text}
            </span>
            {item.badge}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * What Apply would change, and the Apply button. With `repair`, the
 * bundle is the applied one and these are the differences made here
 * since (drift): the card warns and its button re-applies.
 */
export function BrainPreviewCard({
  preview,
  bundleHash,
  busy,
  onApply,
  repair = false,
}: {
  preview: BrainPreview;
  bundleHash: string;
  busy: boolean;
  onApply: () => void;
  repair?: boolean;
}) {
  const t = useTranslations('AiBrain');
  const blocked = preview.blocking.length > 0;
  const knowledge = preview.knowledge;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{repair ? t('drift.title') : t('preview.title')}</CardTitle>
        <CardDescription>
          {t('preview.description', { hash: shortHash(bundleHash) })}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {repair ? (
          <p
            role="status"
            className="bg-warning-soft text-warning rounded-md px-3 py-2 text-sm"
          >
            {t('drift.description')}
          </p>
        ) : null}
        {preview.bot.length > 0 ? (
          <Section title={t('preview.bot')}>
            <ul className="space-y-3">
              {preview.bot.map((change) => (
                <li key={change.field} className="space-y-1">
                  <p className="text-sm font-medium">
                    {t(`fields.${change.field}`)}
                  </p>
                  <div className="flex flex-wrap items-start gap-2">
                    <BotValue
                      field={change.field}
                      value={change.from}
                      side="from"
                    />
                    <ArrowRight className="text-muted-foreground mt-1 size-4 shrink-0 rtl:rotate-180" />
                    <BotValue
                      field={change.field}
                      value={change.to}
                      side="to"
                    />
                  </div>
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        {preview.partner_banks ? (
          <Section title={t('preview.banks')}>
            <div className="flex flex-wrap items-center gap-2">
              {preview.partner_banks.from === null ? (
                <span className="text-muted-foreground text-sm italic">
                  {t('preview.builtIn')}
                </span>
              ) : (
                <ChipList
                  items={preview.partner_banks.from}
                  empty={t('preview.noKeywords')}
                />
              )}
              <ArrowRight className="text-muted-foreground size-4 shrink-0 rtl:rotate-180" />
              <ChipList
                items={preview.partner_banks.to}
                empty={t('preview.noKeywords')}
              />
            </div>
          </Section>
        ) : null}

        {knowledge ? (
          <Section title={t('preview.knowledge')}>
            {(['added', 'changed', 'removed'] as const).map((kind) => (
              <ItemList
                key={kind}
                label={t(`preview.${kind}`)}
                items={knowledge[kind].map((d) => ({
                  id: d.key,
                  text: d.title,
                }))}
              />
            ))}
            <p className="text-muted-foreground text-xs">
              {t('preview.unchanged', { count: knowledge.unchanged })}
            </p>
          </Section>
        ) : null}

        {preview.answers ? (
          <Section title={t('preview.answers')}>
            <ItemList
              label={t('preview.added')}
              items={preview.answers.added.map((a) => ({
                id: a.ref,
                text: a.question,
              }))}
            />
            <ItemList
              label={t('preview.changed')}
              items={preview.answers.changed.map((a) => ({
                id: a.ref,
                text: a.question,
                badge:
                  a.loses_approval || a.takes_over ? (
                    <span className="flex flex-wrap gap-1">
                      {a.takes_over ? (
                        <span className="bg-info-soft text-info rounded-full px-2 py-0.5 text-xs font-medium">
                          {t('preview.takesOver')}
                        </span>
                      ) : null}
                      {a.loses_approval ? (
                        <span className="bg-warning-soft text-warning rounded-full px-2 py-0.5 text-xs font-medium">
                          {t('preview.reapproval')}
                        </span>
                      ) : null}
                    </span>
                  ) : undefined,
              }))}
            />
            <ItemList
              label={t('preview.removed')}
              items={preview.answers.removed.map((a) => ({
                id: a.ref,
                text: a.question,
              }))}
            />
            <p className="text-muted-foreground text-xs">
              {t('preview.unchanged', { count: preview.answers.unchanged })}
            </p>
          </Section>
        ) : null}

        {preview.tests ? (
          <Section title={t('preview.tests')}>
            <p className="text-sm">
              {t('preview.testsCount', {
                cases: preview.tests.cases,
                hard: preview.tests.hard,
              })}
            </p>
          </Section>
        ) : null}

        {blocked ? (
          <div
            role="alert"
            className="bg-warning-soft text-warning flex gap-2 rounded-md p-3 text-sm"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="space-y-1">
              <p className="font-medium">{t('preview.blockingTitle')}</p>
              <ul className="space-y-0.5">
                {preview.blocking.map((reason) => {
                  const msg = blockingMessage(reason);
                  return (
                    <li key={reason}>
                      {t(msg.key, { reason: msg.reason ?? '' })}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        ) : null}

        <div className="flex justify-end">
          <Button onClick={onApply} disabled={blocked || busy}>
            {busy ? <Loader2 className="animate-spin" /> : null}
            {repair ? t('drift.reapply') : t('preview.apply')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
