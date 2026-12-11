import {
  COMMAND_SEARCH_MIN_CHARS,
  searchContactsForBar,
} from '@/lib/command/contact-search';
import type { ToolHandler } from '@/lib/assist/router';
import {
  argObject,
  asData,
  assertCaller,
  maskPhone,
  onlyKeys,
  ToolArgError,
  type ReadToolDeps,
} from './common';

export const SEARCH_CONTACTS_MAX = 10;

/** Close-match contact search, as the caller's RLS shows contacts. */
export function searchContactsTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    onlyKeys(args, ['query', 'limit']);
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query.length < COMMAND_SEARCH_MIN_CHARS || query.length > 100)
      throw new ToolArgError(
        `query must be ${COMMAND_SEARCH_MIN_CHARS}-100 characters`
      );
    let limit = SEARCH_CONTACTS_MAX;
    if (args.limit !== undefined) {
      if (
        !Number.isInteger(args.limit) ||
        (args.limit as number) < 1 ||
        (args.limit as number) > SEARCH_CONTACTS_MAX
      )
        throw new ToolArgError(`limit must be 1-${SEARCH_CONTACTS_MAX}`);
      limit = args.limit as number;
    }
    const found = await searchContactsForBar(
      deps.rls,
      query,
      () => true,
      false
    );
    const rows = (found ?? []).slice(0, limit);
    return asData({
      contacts: rows.map((c) => ({
        id: c.id,
        name: c.name,
        phone: maskPhone(c.phone),
        closeMatch: c.closeMatch,
      })),
      truncated: (found?.length ?? 0) > rows.length,
    });
  };
}
