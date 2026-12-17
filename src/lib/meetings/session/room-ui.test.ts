import { describe, expect, it, vi } from 'vitest';

import { PANEL_DEFAULT_WIDTH } from '@/lib/meetings/room-ui/panels';

import { createRoomUi } from './room-ui';

describe('createRoomUi', () => {
  it('starts on the defaults the room had', () => {
    expect(createRoomUi().getSnapshot()).toEqual({
      layout: 'auto',
      hideSelf: false,
      pinnedKey: null,
      page: 0,
      panel: null,
      panelWidth: PANEL_DEFAULT_WIDTH,
      chatSeenAt: null,
      recorder: null,
      popout: null,
      inviting: false,
      people: {},
    });
  });

  it('holds an invite request while the People panel is open', () => {
    const ui = createRoomUi();
    ui.setPanel('people');
    ui.setInviting(true);
    expect(ui.getSnapshot().inviting).toBe(true);
    ui.setPanel('people');
    expect(ui.getSnapshot().inviting).toBe(true);
  });

  it.each(['chat', null] as const)(
    'forgets an invite request when the panel moves to %s',
    (panel) => {
      const ui = createRoomUi();
      ui.setPanel('people');
      ui.setInviting(true);
      ui.setPanel(panel);
      expect(ui.getSnapshot().inviting).toBe(false);
    }
  );

  it('keeps every field and tells subscribers', () => {
    const ui = createRoomUi();
    const fn = vi.fn();
    ui.subscribe(fn);
    ui.setLayout('focus');
    ui.setHideSelf(true);
    ui.setPinnedKey('p1:camera');
    ui.setPage(2);
    ui.setPanel('chat');
    ui.setPanelWidth(400);
    ui.setChatSeenAt('2026-11-05T10:00:00Z');
    ui.setPeople({ bee: { name: 'Bee Agent', avatarUrl: null } });
    expect(ui.getSnapshot()).toEqual({
      layout: 'focus',
      hideSelf: true,
      pinnedKey: 'p1:camera',
      page: 2,
      panel: 'chat',
      panelWidth: 400,
      chatSeenAt: '2026-11-05T10:00:00Z',
      recorder: null,
      popout: null,
      inviting: false,
      people: { bee: { name: 'Bee Agent', avatarUrl: null } },
    });
    expect(fn).toHaveBeenCalledTimes(8);
  });

  it('keeps the snapshot identical when nothing changed', () => {
    const ui = createRoomUi();
    const fn = vi.fn();
    ui.subscribe(fn);
    const before = ui.getSnapshot();
    ui.setPage(0);
    expect(ui.getSnapshot()).toBe(before);
    expect(fn).not.toHaveBeenCalled();
  });
});
