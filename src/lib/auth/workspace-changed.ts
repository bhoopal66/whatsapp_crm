// ============================================================
// "The screen that asked shows another workspace than the active one."
//
// 412, not 409: a caller reads a 409 as its own conflict (a campaign's
// running pass, an ended meeting, an edit made elsewhere). The code says
// which 412 it is; `fetchWithWorkspace` acts on it once for every caller.
// No server import here: the browser reads the constants too.
// ============================================================

export const WORKSPACE_CHANGED_STATUS = 412;
export const WORKSPACE_CHANGED_CODE = 'workspace_changed';

export class WorkspaceChangedError extends Error {
  readonly status = WORKSPACE_CHANGED_STATUS;
  constructor(
    message = 'You have switched to another workspace. Reload this page first.'
  ) {
    super(message);
    this.name = 'WorkspaceChangedError';
  }
  toBody(): { error: string; code: string } {
    return { error: this.message, code: WORKSPACE_CHANGED_CODE };
  }
}
