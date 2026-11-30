import { Fragment } from 'react';

import { mentionSegments } from '@/lib/groups/mentions';

/**
 * A group message body with each `@<digits>` mention shown as `@Name`
 * (or `@+<digits>` when the member is not known), as WhatsApp shows it.
 */
export function MentionText({
  body,
  nameOf,
}: {
  body: string;
  nameOf?: (waId: string) => string | null | undefined;
}) {
  const segments = mentionSegments(body, nameOf ?? (() => null));
  return (
    <>
      {segments.map((s, i) =>
        s.type === 'text' ? (
          <Fragment key={i}>{s.text}</Fragment>
        ) : (
          <span key={i} className="text-primary font-medium" dir="auto">
            @{s.label}
          </span>
        )
      )}
    </>
  );
}
