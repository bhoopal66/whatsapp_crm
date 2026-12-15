import { describe, expect, it } from 'vitest';

import {
  planDealRoomSummary,
  type DealRoomSummaryRow,
} from './deal-room-summary';
import { SUMMARY_MIN_MESSAGES } from './keys';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const R1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const R2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
const MGR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const row = (over: Partial<DealRoomSummaryRow> = {}): DealRoomSummaryRow => ({
  account_id: A,
  room_id: R1,
  since: '2026-12-14T08:00:00.000Z',
  new_messages: 23,
  assignee: MGR,
  ...over,
});

describe('planDealRoomSummary', () => {
  it('proposes one summary per room, to the manager the row names, with the count', () => {
    expect(
      planDealRoomSummary({
        accountId: A,
        rows: [row(), row({ room_id: R2, new_messages: SUMMARY_MIN_MESSAGES })],
      })
    ).toEqual([
      { roomId: R1, newMessages: 23, assignee: MGR },
      { roomId: R2, newMessages: SUMMARY_MIN_MESSAGES, assignee: MGR },
    ]);
  });

  it("never proposes another workspace's room", () => {
    expect(
      planDealRoomSummary({ accountId: A, rows: [row({ account_id: B })] })
    ).toEqual([]);
  });

  it('leaves out a room with nobody to ask', () => {
    for (const assignee of [null, ''])
      expect(
        planDealRoomSummary({ accountId: A, rows: [row({ assignee })] })
      ).toEqual([]);
  });

  it('leaves out a room under the minimum, or with a count that is not one', () => {
    for (const new_messages of [SUMMARY_MIN_MESSAGES - 1, 0, -5, 20.5, NaN])
      expect(
        planDealRoomSummary({ accountId: A, rows: [row({ new_messages })] }),
        String(new_messages)
      ).toEqual([]);
  });

  it('proposes a room once, even if the answer repeats it', () => {
    expect(
      planDealRoomSummary({
        accountId: A,
        rows: [row(), row({ new_messages: 40 })],
      })
    ).toEqual([{ roomId: R1, newMessages: 23, assignee: MGR }]);
  });
});
