import type { SurfaceNumbers, WhatsAppChannel } from './channels';
import { leastBusy, type NumberLoad } from './spread';

/**
 * The numbers one pass of a campaign goes out from.
 *
 * While the phones share new work (spread.ts), every message goes out from
 * the one whose turn it is; one to somebody who has a chat from the number of
 * that chat, while it may. The pass keeps count itself: a campaign's message
 * is in the database's figures only once the phone reports it. A number that
 * failed or is at its daily limit is left out for the rest of the pass.
 */
export class CampaignNumbers {
  private left: readonly WhatsAppChannel[];
  private readonly loads: Map<string, NumberLoad> | null;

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
    const { loads } = this;
    if (!loads) return this.left[0] ?? null;
    const usable = this.left.filter((c) => {
      const load = loads.get(c.id);
      return (
        !startsChat ||
        !load ||
        load.campaignLimit === null ||
        load.today < load.campaignLimit
      );
    });
    return usable.find((c) => c.id === ownId) ?? leastBusy(usable, loads);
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
