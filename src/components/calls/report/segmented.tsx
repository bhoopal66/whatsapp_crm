import { cn } from '@/lib/utils';

export interface Choice<T extends string> {
  value: T;
  label: string;
}

/** A row of buttons, one pressed. */
export function Segmented<T extends string>({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: T;
  choices: Choice<T>[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="border-border bg-muted flex max-w-full flex-wrap gap-0.5 rounded-lg border p-0.5"
    >
      {choices.map((c) => (
        <button
          key={c.value}
          type="button"
          aria-pressed={c.value === value}
          onClick={() => onChange(c.value)}
          className={cn(
            'focus-visible:ring-ring h-7 rounded-md px-2.5 text-xs whitespace-nowrap outline-none focus-visible:ring-2',
            c.value === value
              ? 'bg-card text-foreground font-medium shadow-xs'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}
