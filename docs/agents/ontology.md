### Ontology (`lib/ontology/*`, `docs/ontology/`)

A map from the business concepts (contact, conversation, deal, case, …)
to the tables behind them, with the relations between them, for people
and for the AI features. `docs/ontology/README.md` is the readable
version and `docs/ontology/ontology.json` the machine-readable one; both
are **generated**, never edited by hand.

- **Two halves.** `concepts.ts` is hand-written: the areas (`DOMAINS`),
  concepts with their definition, synonyms, UI label key and access rule,
  and `RELATIONS`. `extract.ts` replays `supabase/migrations` for columns
  and foreign keys; `build.ts` joins them with the PDPL data map and the
  message catalogues.
- **Regenerate with `npm run ontology`** after a migration or a change to
  `concepts.ts`. `ontology.test.ts` fails when the committed files are
  stale, a table is in no area, or a concept, attribute, relation column
  or label key does not exist.
- **A new table needs an area**: add it (or a prefix) to its domain's
  `tables` in `concepts.ts`, just as `data-map.ts` needs it classified.
- **FK vs convention.** A relation is marked `fk` only when the
  migrations declare its column a foreign key. `extract.ts` is a reader
  for documentation, not a SQL parser: it replays `DO` blocks and
  `DROP CONSTRAINT`, but not DDL built in an `EXECUTE` string (147's
  chat-tag suggestion keys), and a column with two keys shows one.
  Checked 2026-12-13 against a database rebuilt from all migrations:
  338/338 tables and 3,352/3,352 columns match, and every key it names
  exists.
- **The app layer (`system.ts`).** Who acts (roles, customers, API keys,
  the bot), the ways in, every AI caller's tools with the concepts they
  read or change, the webhook events and the API scopes. Hand-written
  and pinned by `system.test.ts` to the code it describes: the four
  assistant registries (names and risk), the MCP server's
  `registerTool` names, the Copilot's `READ_OPERATIONS`,
  `WEBHOOK_EVENTS`, `API_SCOPES` and `ACCOUNT_ROLES`. A new tool, event
  or scope fails that test until it is described here; then run
  `npm run ontology`.
- **Tables only.** Views are out of scope; they read the tables listed.
- **Access text is a pointer**, not the rule: the SQL predicate it names
  decides, as everywhere else.
