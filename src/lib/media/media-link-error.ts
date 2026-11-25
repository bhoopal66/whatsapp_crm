/**
 * Why an attachment in our own Storage could not be handed to a gateway.
 * Thrown before any gateway is asked, so nothing was sent. `unavailable`
 * (Storage did not answer) passes on its own; the others are about the
 * file itself. The message is shown to staff and API clients.
 */
export type MediaLinkReason =
  'other_account' | 'signed_link' | 'missing' | 'unavailable';

const MESSAGES: Record<MediaLinkReason, string> = {
  other_account:
    'The attached file belongs to another workspace, so nothing was sent.',
  signed_link:
    'The attached link is a temporary link to a stored file, so nothing was sent. Attach the file itself.',
  missing:
    'The attached file is no longer in storage, so nothing was sent. Attach it again.',
  unavailable:
    'The attached file could not be prepared for sending, so nothing was sent. Please try again.',
};

export class MediaLinkError extends Error {
  constructor(readonly reason: MediaLinkReason) {
    super(MESSAGES[reason]);
    this.name = 'MediaLinkError';
  }

  get transient(): boolean {
    return this.reason === 'unavailable';
  }
}
