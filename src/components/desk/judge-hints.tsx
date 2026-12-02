'use client';

import { CircleAlert, Sparkles, Star } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  adoptableKind,
  type AdoptableKind,
  type JudgeSuggestions,
  type ShownBand,
} from '@/lib/desk/judge-ui';

function Band({ band }: { band: ShownBand }) {
  const t = useTranslations('DeskSuggest');
  return (
    <Badge variant="outline">
      {band === 'strong' ? <Star aria-hidden /> : <Sparkles aria-hidden />}
      {t(`band.${band}`)}
    </Badge>
  );
}

/**
 * What Jev read in the file, as suggestions only: a "reads as" line, a kind
 * and a document type a person may adopt with a button (nothing is applied
 * for them), and warnings about the file. It never touches the case choice.
 * Without a handler (the Tray tab, which has no kind or document field) a
 * button is simply not offered.
 */
export function JudgeHints({
  s,
  onUseKind,
  onUseDocType,
}: {
  s: JudgeSuggestions;
  onUseKind?: (k: AdoptableKind) => void;
  onUseDocType?: (docKey: string) => void;
}) {
  const t = useTranslations('DeskSuggest');
  const kind = adoptableKind(s.kind?.value);
  if (
    !s.readsAs &&
    !kind &&
    !s.docType &&
    !s.companyInFile &&
    s.flags.length === 0
  )
    return null;
  return (
    <section
      aria-label={t('title')}
      className="bg-card-2 space-y-2 rounded-md border p-3 text-sm"
    >
      <p className="text-muted-foreground text-xs">{t('title')}</p>
      {s.readsAs && (
        <p className="flex flex-wrap items-center gap-2 font-medium">
          {t('readsAs')} {s.readsAs.text}
          <Band band={s.readsAs.band} />
        </p>
      )}
      {s.companyInFile && (
        <p>
          {t('companyInFile', { name: s.companyInFile.value })}{' '}
          <Band band={s.companyInFile.band} />
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {onUseKind && kind && s.kind && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onUseKind(kind)}
          >
            {t('useKind', { kind: t(`kind.${kind}`) })}
            <Band band={s.kind.band} />
          </Button>
        )}
        {onUseDocType && s.docType && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onUseDocType(s.docType!.docKey)}
          >
            {t('useDocType', { label: s.docType.label })}
            <Band band={s.docType.band} />
          </Button>
        )}
      </div>
      {s.flags.length > 0 && (
        <ul className="space-y-1">
          {s.flags.map((f) => (
            <li key={f.code} className="flex items-start gap-1.5">
              <CircleAlert
                aria-hidden
                className="text-warning mt-0.5 size-4 shrink-0"
              />
              <span>
                {t(`flag.${f.code}`)} <Band band={f.band} />
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-muted-foreground text-xs">{t('note')}</p>
    </section>
  );
}
