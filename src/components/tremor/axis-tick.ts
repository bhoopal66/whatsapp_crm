/**
 * How the labels of a chart's axes look: an axis's `tick`.
 *
 * Recharts 3 draws the labels in a layer of their own, outside the axis's
 * group, so a class on <XAxis> or <YAxis> never reaches them: they came out
 * black on the dark card, and at the page's full size.
 *
 * The size is a style and not a prop, because recharts measures a label by
 * its style when it breaks a long one into lines.
 *
 * The direction is for Arabic: in a right-to-left text the label's "end",
 * which recharts puts at the axis, is its left side, so the labels at the
 * side lay over the bars. `plaintext` keeps the words of an Arabic label in
 * their own order.
 */
export const AXIS_TICK = {
  fill: 'var(--muted-foreground)',
  style: { fontSize: 12, direction: 'ltr', unicodeBidi: 'plaintext' },
} as const;
