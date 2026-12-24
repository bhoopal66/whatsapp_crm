import {
  isValidElement,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// No DOM here: React's hooks are stood in for, as in
// hooks/live-read-wiring.test.tsx, but a state set stays for the next
// `render`, and an effect runs when what it depends on changed.
const slots: unknown[] = [];
let at = 0;
vi.mock('react', async (importOriginal) => {
  const slot = <T,>(init: () => T) => {
    const i = at++;
    if (!(i in slots)) slots[i] = init();
    return i;
  };
  return {
    ...(await importOriginal<typeof import('react')>()),
    useState: (init: unknown) => {
      const i = slot(() => (typeof init === 'function' ? init() : init));
      const set = (next: unknown) => {
        slots[i] = typeof next === 'function' ? next(slots[i]) : next;
      };
      return [slots[i], set];
    },
    useRef: (current: unknown) => slots[slot(() => ({ current }))],
    useId: () => 'id',
    useEffect: (effect: () => void, deps: unknown[]) => {
      const i = slot(() => null);
      const had = slots[i] as unknown[] | null;
      slots[i] = deps;
      if (!had || deps.some((d, k) => d !== had[k])) effect();
    },
  };
});
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

import { StaffAssistantPanel } from './staff-assistant-panel';
import { StaffNoteCard } from './staff-note-card';

type Props = Record<string, unknown> & { children?: ReactNode };
type El = ReactElement<Props>;

/** Every element in the panel's own output, at any depth. */
function all(node: ReactNode, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) all(n, out);
  else if (isValidElement<Props>(node)) {
    out.push(node);
    all(node.props.children, out);
  }
  return out;
}

const focus = vi.fn();
/** The panel as it stands now. */
function render(open = true): El[] {
  let els: El[] = [];
  // A state set while rendering is drawn by rendering again.
  for (let i = 0; i < 3; i++) {
    at = 0;
    els = all(StaffAssistantPanel({ open, onOpenChange: () => {} }));
  }
  const box = els.find((e) => e.type === Textarea);
  const ref = box?.props.ref as Ref<unknown> & { current: unknown };
  if (ref) ref.current = { focus };
  return els;
}
const text = (e: El) => JSON.stringify(e.props.children ?? '');
const click = (label: string) => {
  const hit = render().find(
    (e) =>
      (e.type === Button || e.type === 'button') &&
      text(e).includes(`"${label}"`)
  );
  if (!hit) throw new Error(`no button ${label}`);
  (hit.props.onClick as () => void)();
};
const cards = () =>
  render()
    .filter((e) => e.type === StaffNoteCard)
    .map((e) => e.props as unknown as Parameters<typeof StaffNoteCard>[0]);
const type = (value: string) =>
  (
    render().find((e) => e.type === Textarea)!.props.onChange as (e: {
      target: { value: string };
    }) => void
  )({ target: { value } });

const CARD = {
  pendingId: 'p1',
  nonce: 'n1',
  contactId: 'c1',
  note: 'Sends it on Sunday',
  customer: { name: 'Asha', phoneEnding: '4567' },
  masked: false,
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const sent: { url: string; body: Record<string, unknown> }[] = [];
/** Answers the next save with this, once it is called. */
let finishRun: (r: Response) => void = () => {};
let touch = false;

beforeEach(() => {
  slots.length = 0;
  sent.length = 0;
  touch = false;
  focus.mockClear();
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: touch }),
    dispatchEvent: () => true,
  });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
    if (url.endsWith('/settings'))
      return json({ enabled: true, canUse: true, canToggle: false });
    if (url.endsWith('/run'))
      return new Promise<Response>((r) => (finishRun = r));
    if (url.endsWith('/revise')) return json({ pendingId: 'p2', nonce: 'n2' });
    if (url.endsWith('/staff'))
      return json({
        answer: 'Ready.',
        stoppedBy: 'answer',
        calls: [],
        cards: [CARD, { ...CARD, pendingId: 'p9', contactId: 'c9' }],
      });
    return json({ ok: true });
  });
});
afterEach(() => vi.unstubAllGlobals());

/** Open, ask, and wait for an answer that prepared two notes. */
async function answered() {
  await vi.waitFor(() => click('example1'));
  click('send');
  await vi.waitFor(() => expect(cards()).toHaveLength(2));
  focus.mockClear();
}

describe('the focus, once a pressed button goes away', () => {
  it('goes to the question box after an example and after Send', async () => {
    await vi.waitFor(() => click('example1'));
    expect(focus).toHaveBeenCalledTimes(1);
    click('send');
    expect(focus).toHaveBeenCalledTimes(2);
  });

  it('goes there after Cancel, Don’t save and New chat, not after Edit', async () => {
    await answered();
    cards()[0].onDraft('Sends it on Monday');
    expect(focus).not.toHaveBeenCalled();
    cards()[0].onDraft(undefined);
    expect(focus).toHaveBeenCalledTimes(1);
    cards()[0].onDrop();
    expect(focus).toHaveBeenCalledTimes(2);
    click('newChat');
    expect(focus).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['saved', () => json({ ok: true, result: { noteId: 'x' } })],
    ['lost', () => json({ code: 'unsure' }, 503)],
  ])(
    'goes there when Save is pressed, not when the note is %s',
    async (state, answer) => {
      await answered();
      cards()[0].onSave();
      expect(focus).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(sent.at(-1)?.url).toBe('/api/assist/staff/run')
      );
      finishRun(answer());
      await vi.waitFor(() => expect(cards()[0].note.state).toBe(state));
      expect(focus).toHaveBeenCalledTimes(1);
    }
  );

  it('stays away on a touch screen, where it opens the keyboard', async () => {
    await answered();
    touch = true;
    cards()[0].onSave();
    cards()[1].onDrop();
    click('newChat');
    expect(focus).not.toHaveBeenCalled();
  });
});

describe('a note being changed', () => {
  it('is kept while the window is closed, and Save sends that text', async () => {
    await answered();
    cards()[0].onDraft('Sends it on Monday');
    render(false);
    expect(cards()).toHaveLength(0);
    // Opened again: its switch is read first.
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    expect(cards()[0].note.draft).toBe('Sends it on Monday');
    expect(cards()[1].note.draft).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain('Monday');
    cards()[0].onSave();
    await vi.waitFor(() =>
      expect(sent.at(-1)).toEqual({
        url: '/api/assist/staff/run',
        body: {
          pendingId: 'p2',
          tool: 'add_contact_note',
          args: { contactId: 'c1', note: 'Sends it on Monday' },
        },
      })
    );
  });

  it('is not sent along with another question', async () => {
    await answered();
    cards()[0].onDraft('Sends it on Monday');
    type('And his case?');
    click('send');
    const { url, body } = sent.at(-1)!;
    expect(url).toBe('/api/assist/staff');
    expect(JSON.stringify(body)).toContain('Sends it on Sunday');
    expect(JSON.stringify(body)).not.toContain('Monday');
  });
});
