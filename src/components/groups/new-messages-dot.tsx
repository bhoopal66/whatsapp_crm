/** On a tab that is not open: it holds messages the reader has not seen. */
export function NewMessagesDot({ label }: { label: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="bg-wa-green size-2 shrink-0 rounded-full"
    />
  );
}
