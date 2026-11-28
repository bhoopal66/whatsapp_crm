import {
  loadMediaBlob,
  MediaResponseError,
  type MediaFetch,
} from './blob-cache';
import { IMAGE_HEAD_BYTES, tooLargeToDraw } from './image-pixels';

/** The picture claims more pixels than a tab can draw. Download only. */
export class PictureTooLargeError extends Error {
  constructor() {
    super('This picture is too large to show');
    this.name = 'PictureTooLargeError';
  }
}

/**
 * `loadMediaBlob` for bytes an `<img>` is about to draw. The routes refuse
 * a picture that claims a billion pixels only when an element asks for it
 * (`sec-fetch-dest: image`); a fetch, whose bytes may also be saved, gets
 * it. Judged on the bytes whatever type they were declared as: an `<img>`
 * draws what it recognises.
 */
export async function loadDrawableBlob(
  url: string,
  fetchImpl?: MediaFetch
): Promise<Blob> {
  const blob = await loadMediaBlob(url, fetchImpl);
  const head = await blob.slice(0, IMAGE_HEAD_BYTES).arrayBuffer();
  if (tooLargeToDraw(new Uint8Array(head))) throw new PictureTooLargeError();
  return blob;
}

/**
 * How a failed load is shown. The routes answer 413 for a picture too large
 * to draw: that is a download, not a Retry that can never succeed.
 */
export function mediaFailure(err: unknown): 'tooLarge' | 'error' {
  if (err instanceof PictureTooLargeError) return 'tooLarge';
  if (err instanceof MediaResponseError && err.status === 413)
    return 'tooLarge';
  return 'error';
}
