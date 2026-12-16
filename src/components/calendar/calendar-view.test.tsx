import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// No DOM here: FullCalendar is a stub that keeps the props it is given,
// and the test calls them as FullCalendar does.
type Arg = Record<string, unknown>;
interface GridProps {
  select: (arg: Arg) => void;
  eventContent: (arg: Arg) => ReactElement;
  eventClassNames: (arg: Arg) => string[];
  eventDidMount: (arg: Arg) => void;
  eventWillUnmount: (arg: Arg) => void;
}
const grid = vi.hoisted(() => ({ props: null as unknown }));
vi.mock('@fullcalendar/react', () => ({
  default: (props: unknown) => {
    grid.props = props;
    return null;
  },
}));
const menus = vi.hoisted(() => ({ register: vi.fn(() => () => {}) }));
vi.mock('@/components/context-menu/registry', () => ({
  registerContextMenuItems: menus.register,
}));
vi.mock('@/components/meetings/meeting-form-dialog', () => ({
  MeetingFormDialog: () => null,
}));
vi.mock('@/components/meetings/use-workspace-members', () => ({
  useMeetingTimeZone: () => 'Asia/Dubai',
}));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => false }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }));
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}));

import { anEvent } from '@/lib/calendar/ui/test-items';
import { CalendarView } from './calendar-view';

const START = new Date('2026-12-16T06:00:00Z');
const END = new Date('2026-12-16T07:30:00Z');
const argFor = (extendedProps: object) => ({
  event: { allDay: false, start: START, end: END, extendedProps },
  el: { dataset: {} as Record<string, string> },
  timeText: '10 – 11:30 AM',
  view: { type: 'timeGridWeek', calendar: { formatDate: () => '10 AM' } },
});

const onSelectRange = vi.fn();
let props: GridProps;
beforeEach(() => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  menus.register.mockClear();
  onSelectRange.mockClear();
  renderToStaticMarkup(<CalendarView onSelectRange={onSelectRange} />);
  props = grid.props as GridProps;
});
afterEach(() => vi.unstubAllGlobals());

// `selectMirror` draws an event of FullCalendar's own over the time being
// picked. It carries no item, and reading one crashed the screen on every
// click or drag over free time in the day and week views.
describe('the placeholder over the time being picked', () => {
  const placeholder = () => argFor({});

  it('shows its time, styled as the event it becomes', () => {
    const arg = placeholder();
    expect(renderToStaticMarkup(props.eventContent(arg))).toContain(
      '10 – 11:30 AM'
    );
    expect(props.eventClassNames(arg)).toEqual(['cal-ev', 'cal-ev--new']);
  });

  it('is no item: no key to find it by, and no menu', () => {
    const arg = placeholder();
    props.eventDidMount(arg);
    expect(arg.el.dataset).toEqual({});
    expect(menus.register).not.toHaveBeenCalled();
    expect(() => props.eventWillUnmount(arg)).not.toThrow();
  });

  // Saved with Enter, or left with Escape: no click takes it away then.
  it('hands its time over and goes, not to cover the new event', () => {
    const unselect = vi.fn();
    const view = { calendar: { unselect } };
    props.select({ start: START, end: END, allDay: false, view });
    expect(onSelectRange).toHaveBeenCalledWith(START, END, false);
    expect(unselect).toHaveBeenCalledTimes(1);
  });
});

describe('an event on the grid', () => {
  it('keeps its title, its key and its menu', () => {
    const arg = argFor({ item: anEvent({ title: 'Planning' }) });
    expect(renderToStaticMarkup(props.eventContent(arg))).toContain('Planning');
    expect(props.eventClassNames(arg)).toEqual([]);
    props.eventDidMount(arg);
    expect(arg.el.dataset.itemKey).toBe('event:e1:2026-10-15T06:00:00.000Z');
    expect(menus.register).toHaveBeenCalledTimes(1);
  });
});
