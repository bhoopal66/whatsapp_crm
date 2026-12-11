'use client';

/**
 * A searchable multi-select for the Staff alerts editor: a popover of
 * checkboxes with a search box, the chosen ones as removable badges.
 * The search itself is `filterOptions` (lib/staff-alerts/editor.ts).
 */
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown, X } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  filterOptions,
  toggleId,
  type MultiSelectOption,
} from '@/lib/staff-alerts/editor';

export function StaffAlertMultiSelect({
  label,
  emptyText,
  options,
  value,
  onChange,
}: {
  label: string;
  /** What an empty choice means, e.g. "Any team". */
  emptyText: string;
  options: readonly MultiSelectOption[];
  value: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const t = useTranslations('StaffAlertsEditor.multi');
  const labelId = useId();
  const [query, setQuery] = useState('');
  const shown = useMemo(() => filterOptions(options, query), [options, query]);
  const byId = useMemo(
    () => new Map(options.map((o) => [o.id, o.label])),
    [options]
  );

  return (
    <div className="space-y-1.5">
      <Label id={labelId}>{label}</Label>
      <Popover onOpenChange={(open) => !open && setQuery('')}>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="outline"
              aria-labelledby={labelId}
              className="w-full justify-between font-normal"
            />
          }
        >
          <span className="text-muted-foreground truncate">
            {value.length === 0 ? emptyText : t('chosen', { n: value.length })}
          </span>
          <ChevronDown className="text-muted-foreground size-4" />
        </PopoverTrigger>
        <PopoverContent align="start" aria-label={label} className="w-72 p-0">
          <div className="border-border border-b p-2">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('search')}
              aria-label={t('search')}
              className="h-8"
            />
          </div>
          <div className="max-h-60 overflow-y-auto py-1">
            {shown.length === 0 ? (
              <p className="text-muted-foreground px-3 py-2 text-sm">
                {t('noMatch')}
              </p>
            ) : (
              shown.map((o) => (
                <label
                  key={o.id}
                  className="hover:bg-muted/50 flex min-h-9 cursor-pointer items-center gap-2.5 px-3 py-1.5"
                >
                  <Checkbox
                    checked={value.includes(o.id)}
                    onCheckedChange={() => onChange(toggleId(value, o.id))}
                  />
                  <span className="text-popover-foreground truncate text-sm">
                    {o.label}
                  </span>
                </label>
              ))
            )}
          </div>
        </PopoverContent>
      </Popover>
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map((id) => {
            const name = byId.get(id) ?? t('unknown');
            return (
              <Badge key={id} variant="secondary" className="gap-1 pe-1">
                <span className="max-w-48 truncate">{name}</span>
                <button
                  type="button"
                  onClick={() => onChange(value.filter((x) => x !== id))}
                  aria-label={t('remove', { name })}
                  className="hover:bg-muted rounded-sm p-0.5"
                >
                  <X className="size-3" />
                </button>
              </Badge>
            );
          })}
        </div>
      )}
    </div>
  );
}
