import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

// Jev's re-scan hints on a document's files (394): what they say, who may
// answer, and that an answer is sent once and the hints are re-read.
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({
  useTranslations: () => (k: string, v?: Record<string, unknown>) =>
    v ? `${k}:${JSON.stringify(v)}` : k,
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { Button } from '@/components/ui/button';
import type { CaseFileView } from '@/lib/case-files/view';
import type { FileRescan } from '@/lib/desk/rescans';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { RescanHints } from './rescan-hints';

const F3 = 'f3';
const F2 = 'f2';
const FILES = [
  { id: F3, version: 3 },
  { id: F2, version: 2 },
] as unknown as CaseFileView[];
const HINT: FileRescan = {
  fileId: F3,
  questionId: 'J9a',
  comparedFileId: F2,
  comparedVersion: 2,
  band: 'strong',
  decision: null,
};

function text(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean')
    return '';
  if (typeof node === 'string' || typeof node === 'number') return `${node}`;
  if (Array.isArray(node)) return node.map(text).join('');
  if (typeof node === 'object' && 'props' in node)
    return text((node.props as { children?: ReactNode }).children);
  return '';
}

const view = (
  over: Partial<Parameters<typeof RescanHints>[0]> = {}
): ReactNode =>
  render(() =>
    RescanHints({
      caseId: 'k1',
      hints: [HINT],
      files: FILES,
      canAnswer: true,
      onAnswered: vi.fn(),
      send: vi.fn().mockResolvedValue(200),
      ...over,
    })
  );
const buttons = (node: ReactNode) =>
  findElements(node, (el) => el.type === Button);

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
});

describe('RescanHints', () => {
  it('shows nothing without a hint', () => {
    expect(view({ hints: [] })).toBeNull();
  });

  it('names the new version and the one it looks like, with its band', () => {
    const t = text(view());
    expect(t).toContain('hint:{"version":3,"earlier":2}');
    expect(t).toContain('bands.strong');
    // Neither the list on screen nor the server knows the earlier version.
    const unnamed = text(
      view({ hints: [{ ...HINT, comparedVersion: null }], files: [FILES[0]] })
    );
    expect(unnamed).toContain('hintUnnamed');
  });

  it('says what was answered, and offers Yes / No only to who may answer', () => {
    expect(text(view({ hints: [{ ...HINT, decision: 'no' }] }))).toContain(
      'saidNo'
    );
    expect(buttons(view({ canAnswer: false }))).toHaveLength(0);
    const [yes, no] = buttons(view({ hints: [{ ...HINT, decision: 'yes' }] }));
    expect(yes.props['aria-pressed']).toBe(true);
    expect(no.props['aria-pressed']).toBe(false);
  });

  it('sends the answer once, then re-reads the hints', async () => {
    const send = vi.fn().mockResolvedValue(200);
    const onAnswered = vi.fn();
    const [yes, no] = buttons(view({ send, onAnswered }));
    (yes.props.onClick as () => void)();
    (no.props.onClick as () => void)();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('k1', HINT, 'yes');
    expect(onAnswered).toHaveBeenCalledTimes(1);
  });

  it('says why an answer was not saved, re-reading a hint that is gone', async () => {
    for (const [status, message, reread] of [
      [0, 'saveFailed', false],
      [500, 'saveFailed', false],
      [403, 'notAllowed', false],
      [404, 'gone', true],
    ] as const) {
      resetHooks();
      vi.clearAllMocks();
      const onAnswered = vi.fn();
      const [, no] = buttons(
        view({ send: vi.fn().mockResolvedValue(status), onAnswered })
      );
      (no.props.onClick as () => void)();
      await settle();
      expect(toast.error, String(status)).toHaveBeenCalledWith(message);
      expect(onAnswered, String(status)).toHaveBeenCalledTimes(reread ? 1 : 0);
    }
  });

  it('names the earlier version from the files on screen', () => {
    const t = text(
      view({
        hints: [{ ...HINT, comparedVersion: 7 }],
        files: [
          { id: F3, version: 3 },
          { id: F2, version: 2 },
        ] as unknown as CaseFileView[],
      })
    );
    expect(t).toContain('hint:{"version":3,"earlier":2}');
    // The new file is not in this document's list: no version is guessed.
    expect(text(view({ files: [] }))).toContain('hintUnnamed');
  });
});
