import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { WordingDialog } from './wording-dialog';

const onSave = vi.fn(async (own: string | null) => own !== 'refused');
const onClose = vi.fn();
let saved: string | null;
const dialog = () =>
  render(() =>
    WordingDialog({
      title: 'Title',
      description: 'Description',
      standard: 'The built-in words',
      saved,
      max: 300,
      rows: 3,
      placeholders: [],
      problem: (text) => (text.includes('{') ? 'No braces' : null),
      preview: () => null,
      onSave,
      onClose,
    })
  );
const type = (value: string) =>
  (
    findElements(dialog(), (el) => el.type === Textarea)[0].props.onChange as (
      e: unknown
    ) => void
  )({ target: { value } });
const button = (text: string) =>
  findElements(
    dialog(),
    (el) => el.type === Button && el.props.children === text
  )[0].props as { disabled?: boolean; onClick: () => void };
const save = async () => {
  button('save').onClick();
  await settle();
};

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  saved = 'Our own words';
});

it.each([
  ['blank', '  \n'],
  ['the built-in words', ' The built-in words '],
])('%s: none of their own', async (_what, text) => {
  type(text);
  await save();
  expect(onSave).toHaveBeenCalledWith(null);
  expect(onClose).toHaveBeenCalled();
});

it('saves only a change, and only a text without a problem', () => {
  expect(button('save').disabled).toBe(true);
  type('Other words');
  expect(button('save').disabled).toBe(false);
  type('Other {words}');
  expect(button('save').disabled).toBe(true);
});

it('stays open with the text when it was not saved', async () => {
  type('refused');
  await save();
  expect(toast.error).toHaveBeenCalledWith('wording.saveFailed');
  expect(onClose).not.toHaveBeenCalled();
  expect(button('save').disabled).toBe(false);
});
