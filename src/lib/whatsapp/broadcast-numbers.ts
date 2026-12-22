import type { SurfaceNumbers, WhatsAppChannel } from './channels';
import { leastBusy, type NumberLoad } from './spread';

/**
 * The numbers one pass of a campaign goes out from.
 *
 * While the phones share new work (spread.ts), every message goes out from
 * the one whose turn it is; one to somebody who has a chat from the number of
 * that chat, unless it would start that chat anew and the number may start no
 * more today: then from another, or a campaign to the customers of one number
 * would take weeks. The pass keeps count itself: a campaign's message is in
 * the database's figures only once the phone reports it. A number that failed
 * is left out for the rest of the pass.
 */
export class CampaignNumbers {
  private left: readonly WhatsAppChannel[];
  private readonly loads: Map<string, NumberLoad> | null;
  /** At their daily limit, by the database's count. */
  private readonly full = new Set<string>();

  constructor({ channel, shared }: SurfaceNumbers) {
    this.left = shared ? shared.phones : [channel];
    this.loads = shared && new Map(shared.loads);
  }

  /**
   * Whose turn it is. `startsChat`: the message opens a new chat, for which a
   * campaign has only a part of each number's daily limit (`campaignLimit`).
   * `ownId`: the number the customer's chat is on. Null: none is left that
   * may send it today.
   */
  next(startsChat: boolean, ownId?: string | null): WhatsAppChannel | null {
    const usable = this.left.filter((c) => !startsChat || this.mayStart(c));
    if (!this.loads) return usable[0] ?? null;
    return usable.find((c) => c.id === ownId) ?? leastBusy(usable, this.loads);
  }

  private mayStart({ id }: WhatsAppChannel): boolean {
    const load = this.loads?.get(id);
    return (
      !this.full.has(id) &&
      (!load || load.campaignLimit === null || load.today < load.campaignLimit)
    );
  }

  /** It starts no chat today any more. The ones that go on still have it. */
  startsNoMore(channel: WhatsAppChannel): void {
    this.full.add(channel.id);
  }

  /** It had its turn. `startedChat`: and a new chat came of it. */
  used(channel: WhatsAppChannel, startedChat: boolean): void {
    const load = this.loads?.get(channel.id);
    if (!load) return;
    this.loads?.set(channel.id, {
      ...load,
      today: load.today + (startedChat ? 1 : 0),
      recent: load.recent + 1,
      lastAt: Date.now(),
    });
  }

  /** `gateway`: it is not the number that failed but its gateway. */
  drop(channel: WhatsAppChannel, gateway = false): void {
    this.left = this.left.filter((c) =>
      gateway ? c.provider !== channel.provider : c.id !== channel.id
    );
  }
}
