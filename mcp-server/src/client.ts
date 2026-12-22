// ============================================================
// Taamul Connect public API client.
//
// A thin wrapper over the `/api/v1` REST surface. It attaches the
// bearer key, unwraps the `{ data }` / `{ error }` envelope, and
// turns API failures into a typed TaamulApiError the tools can render
// cleanly. Nothing here knows about MCP — it's just the CRM API.
// ============================================================

import { createHash, randomUUID } from 'node:crypto';

import type { Config } from './config.js';

/** A structured error from the Taamul Connect API envelope (`{ error: { code, message } }`). */
export class TaamulApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'TaamulApiError';
    this.status = status;
    this.code = code;
  }
}

/** Longest wait for an answer, its body included. */
const TIMEOUT_MS = 30_000;

/** Largest answer body read, in bytes. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * One argument as one path segment. encodeURIComponent leaves `.` and `..`
 * alone and the URL parser then resolves them (`..` reaches the parent
 * collection), so those and the empty string are refused here, before any
 * request. Not a uuid rule: some ids (submission ids, template names) are not.
 */
function segment(value: string): string {
  if (value === '' || value === '.' || value === '..') {
    throw new TaamulApiError(
      0,
      'invalid_argument',
      'An id must be a non-empty value other than "." or "..".',
    );
  }
  return encodeURIComponent(value);
}

function tooLarge(): TaamulApiError {
  return new TaamulApiError(
    0,
    'response_too_large',
    `Taamul Connect's answer was too large (response too large: over ${MAX_BODY_BYTES / 1024 / 1024} MiB), so it was not read.`,
  );
}

/** The body as text, refusing early or stopping once it passes the cap. */
async function readCapped(res: Response): Promise<string> {
  const declared = Number(res.headers?.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  // No stream to read (an empty body): text() is the same answer, and capped.
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** No usable answer: whether a write took effect is unknown. */
function unanswered(
  method: string,
  status: number,
  code: string,
  what: string,
): TaamulApiError {
  return new TaamulApiError(
    status,
    code,
    method === 'GET'
      ? `${what}.`
      : `${what}. The request may have gone through: check before sending it again.`,
  );
}

export interface Paginated<T> {
  data: T[];
  next_cursor: string | null;
}

export class TaamulClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  /** Keys of broadcasts without a success yet, by what they send. */
  private readonly openBroadcasts = new Map<string, string>();
  private readonly openTasks = new Map<string, string>();
  private readonly openDeals = new Map<string, string>();

  constructor(config: Pick<Config, 'baseUrl' | 'apiKey'>) {
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
  }

  private async request<T>(
    method: string,
    path: string,
    options: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      idempotencyKey?: string;
    } = {},
  ): Promise<{ data: T; meta?: { next_cursor: string | null } }> {
    const url = new URL(`${this.baseUrl}/api/v1${path}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== null && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // The timeout can also fire while the body is read.
      text = await readCapped(res);
    } catch (err) {
      if (err instanceof TaamulApiError) {
        // Too large: the answer is unread, so a write's outcome is unknown.
        throw unanswered(method, 0, err.code, err.message.replace(/\.$/, ''));
      }
      if ((err as Error).name === 'TimeoutError') {
        throw unanswered(
          method,
          0,
          'timeout',
          `Taamul Connect did not answer within ${TIMEOUT_MS / 1000} seconds`,
        );
      }
      const { message, cause } = err as Error & { cause?: { code?: string } };
      // Never connected: nothing was sent.
      if (cause?.code === 'ECONNREFUSED' || cause?.code === 'ENOTFOUND') {
        throw new TaamulApiError(
          0,
          'network_error',
          `Could not reach Taamul Connect at ${this.baseUrl}: ${message}`,
        );
      }
      throw unanswered(
        method,
        0,
        'network_error',
        `No answer from Taamul Connect at ${this.baseUrl}: ${message}`,
      );
    }

    // A 5xx with no envelope is a proxy's, not the API's own answer.
    const proxyFailed = res.status >= 500 && method !== 'GET';

    let payload: unknown = undefined;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        // Non-JSON body (e.g. an upstream proxy error page).
        if (!res.ok && !proxyFailed) {
          // Never the body's text: it is not the API's and goes to the model.
          throw new TaamulApiError(
            res.status,
            'internal',
            `The server answered ${res.status} without a JSON body`,
          );
        }
      }
    }

    if (!res.ok) {
      const envelope = payload as { error?: { code?: string; message?: string } } | undefined;
      const code = envelope?.error?.code ?? 'internal';
      let message =
        envelope?.error?.message ??
        `The server answered ${res.status} without a JSON body`;
      // Both carry a Retry-After we surface to the model.
      if (res.status === 429 || res.status === 503) {
        const retryAfter = res.headers.get('Retry-After');
        if (retryAfter) message += ` (retry after ${retryAfter}s)`;
      }
      if (proxyFailed && !envelope?.error) {
        throw unanswered(method, res.status, code, message);
      }
      throw new TaamulApiError(res.status, code, message);
    }

    const envelope = payload as
      | { data?: T; meta?: { next_cursor: string | null } }
      | null
      | undefined;
    if (envelope?.data === undefined) {
      throw unanswered(
        method,
        res.status,
        'bad_response',
        `Taamul Connect answered ${res.status} with a body that could not be read`,
      );
    }
    return { data: envelope.data, meta: envelope.meta };
  }

  private async list<T>(
    path: string,
    query: Record<string, string | number | undefined>,
  ): Promise<Paginated<T>> {
    const res = await this.request<T[]>('GET', path, { query });
    return { data: res.data, next_cursor: res.meta?.next_cursor ?? null };
  }

  // --- Identity -----------------------------------------------------

  me(): Promise<{ data: unknown }> {
    return this.request('GET', '/me');
  }

  // --- Messages -----------------------------------------------------

  sendMessage(body: unknown): Promise<{ data: unknown }> {
    // One key per call: whatever repeats this request on the way (a proxy)
    // cannot send the customer the message twice.
    return this.request('POST', '/messages', { body, idempotencyKey: randomUUID() });
  }

  // --- Contacts -----------------------------------------------------

  listContacts(query: {
    limit?: number;
    cursor?: string;
    search?: string;
    opted_out?: boolean;
    lead_source?: string;
    created_since?: string;
  }): Promise<Paginated<unknown>> {
    const { opted_out, ...rest } = query;
    return this.list('/contacts', {
      ...rest,
      opted_out: opted_out === undefined ? undefined : String(opted_out),
    });
  }

  getContact(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/contacts/${segment(id)}`);
  }

  createContact(body: unknown): Promise<{ data: unknown }> {
    return this.request('POST', '/contacts', { body });
  }

  updateContact(id: string, body: unknown): Promise<{ data: unknown }> {
    return this.request('PATCH', `/contacts/${segment(id)}`, { body });
  }

  // --- Conversations ------------------------------------------------

  listConversations(query: {
    limit?: number;
    cursor?: string;
    status?: string;
    contact_id?: string;
    assigned_to?: string;
    chat_tag_id?: string;
    chat_sub_tag_id?: string;
    last_message_since?: string;
    unread?: boolean;
  }): Promise<Paginated<unknown>> {
    const { unread, ...rest } = query;
    return this.list('/conversations', {
      ...rest,
      unread: unread === undefined ? undefined : String(unread),
    });
  }

  getConversation(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/conversations/${segment(id)}`);
  }

  recordOptOut(id: string): Promise<{ data: unknown }> {
    // One way and idempotent: a contact already opted out is answered
    // as it is, so the same call made again is safe.
    return this.request('POST', `/contacts/${segment(id)}/opt-out`);
  }

  listChatTags(): Promise<{ data: unknown }> {
    return this.request('GET', '/chat-tags');
  }

  setChatTag(id: string, body: unknown): Promise<{ data: unknown }> {
    // Setting the same tags again changes nothing and runs no
    // automation: safe to repeat.
    return this.request('PUT', `/conversations/${segment(id)}/chat-tag`, {
      body,
    });
  }

  assignConversation(id: string, body: unknown): Promise<{ data: unknown }> {
    // Setting the same assignee again changes nothing: safe to repeat.
    return this.request('POST', `/conversations/${segment(id)}/assign`, {
      body,
    });
  }

  listConversationMessages(
    id: string,
    query: { limit?: number; cursor?: string },
  ): Promise<Paginated<unknown>> {
    return this.list(`/conversations/${segment(id)}/messages`, query);
  }

  // --- Pipelines, deals and tasks -----------------------------------

  listPipelines(): Promise<{ data: unknown }> {
    return this.request('GET', '/pipelines');
  }

  listDeals(query: {
    limit?: number;
    cursor?: string;
    status?: string;
    pipeline_id?: string;
    stage_id?: string;
    contact_id?: string;
    owner?: string;
    close_from?: string;
    close_to?: string;
    updated_since?: string;
    stage_entered_before?: string;
    closed_since?: string;
    forecast_category?: string;
  }): Promise<Paginated<unknown>> {
    return this.list('/deals', query);
  }

  getDeal(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/deals/${segment(id)}`);
  }

  getDealHistory(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/deals/${segment(id)}/history`);
  }

  listDealContacts(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/deals/${segment(id)}/contacts`);
  }

  setDealContact(id: string, contactId: string, role: string): Promise<{ data: unknown }> {
    return this.request('PUT', `/deals/${segment(id)}/contacts/${segment(contactId)}`, { body: { role } });
  }

  removeDealContact(id: string, contactId: string): Promise<{ data: unknown }> {
    return this.request('DELETE', `/deals/${segment(id)}/contacts/${segment(contactId)}`);
  }

  getDealQualification(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/deals/${segment(id)}/qualification`);
  }

  setDealQualification(id: string, body: unknown): Promise<{ data: unknown }> {
    return this.request('PATCH', `/deals/${segment(id)}/qualification`, { body });
  }

  listActivities(query: {
    limit?: number;
    cursor?: string;
    deal_id?: string;
    contact_id?: string;
    kind?: string;
    logged_by?: string;
    since?: string;
    until?: string;
  }): Promise<Paginated<unknown>> {
    return this.list('/activities', query);
  }

  logActivity(body: unknown): Promise<{ data: unknown }> {
    return this.request('POST', '/activities', { body });
  }

  deleteActivity(id: string): Promise<{ data: unknown }> {
    return this.request('DELETE', `/activities/${segment(id)}`);
  }

  async createDeal(body: unknown): Promise<{ data: unknown }> {
    // As for tasks: the same call made again (after a timeout) takes the
    // same key and is answered with the deal it created (385).
    const content = createHash('sha256')
      .update(JSON.stringify(body))
      .digest('hex');
    const key = this.openDeals.get(content) ?? randomUUID();
    this.openDeals.set(content, key);
    const answer = await this.request('POST', '/deals', {
      body,
      idempotencyKey: key,
    });
    this.openDeals.delete(content);
    return answer;
  }

  updateDeal(id: string, body: unknown): Promise<{ data: unknown }> {
    // Only the fields given are written, so the same call made again
    // writes the same values: safe to repeat after a timeout.
    return this.request('PATCH', `/deals/${segment(id)}`, { body });
  }

  listTemplates(query: {
    all?: boolean;
    language?: string;
    name?: string;
  }): Promise<{ data: unknown }> {
    return this.request('GET', '/templates', {
      query: {
        all: query.all ? 'true' : undefined,
        language: query.language,
        name: query.name,
      },
    });
  }

  listMembers(query: { team_id?: string; role?: string }): Promise<{ data: unknown }> {
    // Not paginated: the whole staff roster in one answer.
    return this.request('GET', '/members', { query });
  }

  listTasks(query: {
    limit?: number;
    cursor?: string;
    status?: string;
    contact_id?: string;
    conversation_id?: string;
    deal_id?: string;
    assigned_to?: string;
    due_before?: string;
    due_after?: string;
  }): Promise<Paginated<unknown>> {
    return this.list('/tasks', query);
  }

  listCalls(query: {
    limit?: number;
    cursor?: string;
    contact_id?: string;
    conversation_id?: string;
    deal_id?: string;
    agent?: string;
    direction?: string;
    status?: string;
    missed?: boolean;
    since?: string;
    until?: string;
  }): Promise<Paginated<unknown>> {
    const { missed, ...rest } = query;
    return this.list('/calls', {
      ...rest,
      missed: missed === undefined ? undefined : String(missed),
    });
  }

  listCases(query: {
    limit?: number;
    cursor?: string;
    contact_id?: string;
    bank?: string;
    stage?: string;
    agent?: string;
    include_closed?: boolean;
    documents_missing?: boolean;
  }): Promise<Paginated<unknown>> {
    const { include_closed, documents_missing, ...rest } = query;
    return this.list('/cases', {
      ...rest,
      include_closed: include_closed === undefined ? undefined : String(include_closed),
      documents_missing: documents_missing === undefined ? undefined : String(documents_missing),
    });
  }

  getCase(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/cases/${segment(id)}`);
  }

  getCall(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/calls/${segment(id)}`);
  }

  getCallAnalysis(id: string): Promise<{ data: unknown }> {
    // POST: every read is written to the call access log first.
    return this.request('POST', `/calls/${segment(id)}/analysis`);
  }

  getCallTranscript(id: string): Promise<{ data: unknown }> {
    // POST: every read is written to the call access log first.
    return this.request('POST', `/calls/${segment(id)}/transcript`);
  }

  getTask(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/tasks/${segment(id)}`);
  }

  updateTask(id: string, body: unknown): Promise<{ data: unknown }> {
    // Only the fields given are written, so the same call made again
    // writes the same values: safe to repeat after a timeout (unless it
    // carries if_updated_at, which its own first write has moved on).
    return this.request('PATCH', `/tasks/${segment(id)}`, { body });
  }

  async createTask(body: unknown): Promise<{ data: unknown }> {
    // As for broadcasts: the same call made again (after a timeout) takes
    // the same key and is answered with the task it created. Only a
    // success ends the key, so the same task can be created again later.
    const content = createHash('sha256')
      .update(JSON.stringify(body))
      .digest('hex');
    const key = this.openTasks.get(content) ?? randomUUID();
    this.openTasks.set(content, key);
    const answer = await this.request('POST', '/tasks', {
      body,
      idempotencyKey: key,
    });
    this.openTasks.delete(content);
    return answer;
  }

  // --- Broadcasts ---------------------------------------------------

  async sendBroadcast(body: unknown): Promise<{ data: unknown }> {
    // A large campaign can take longer than the timeout, and then goes out
    // all the same: the same call made again takes the same key, and is
    // answered with that campaign. Only a success ends the key, so the
    // same campaign can be sent again on purpose.
    const content = createHash('sha256')
      .update(JSON.stringify(body))
      .digest('hex');
    const key = this.openBroadcasts.get(content) ?? randomUUID();
    this.openBroadcasts.set(content, key);
    const answer = await this.request('POST', '/broadcasts', {
      body,
      idempotencyKey: key,
    });
    this.openBroadcasts.delete(content);
    return answer;
  }

  listBroadcasts(query: {
    limit?: number;
    cursor?: string;
    status?: string;
    since?: string;
  }): Promise<Paginated<unknown>> {
    return this.list('/broadcasts', query);
  }

  getBroadcast(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/broadcasts/${segment(id)}`);
  }
}
