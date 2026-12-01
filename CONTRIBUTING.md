# Contributing to Taamul Connect

How changes are made, checked and released. The detailed rules per module
(the invariants that most often bite) are in [`CLAUDE.md`](CLAUDE.md) and
[`docs/agents/`](docs/agents); read the module's file before changing that
area.

## Branches and commits

- Work on a branch off the latest `main` (`feat/…`, `fix/…`, `chore/…`,
  `docs/…`); never commit straight to `main`.
- One logical change per branch. Commit messages read `type(scope): summary`
  in the imperative, with a body that explains **why**.
- `main` is what runs in production. After a release, `main` and the live
  build are the same commit; keep it that way.
- Delete a branch once it is merged.

## Checks before a change is merged

```bash
npm run lint        # 0 errors (CI fails on any error)
npm run typecheck   # tsc --noEmit (give Node 6 GB on this codebase:
                    #   NODE_OPTIONS=--max-old-space-size=6144)
npm test            # the whole Vitest suite
```

- A bug fix comes with a test that fails without the fix.
- Format only the files you touched: `npx prettier --write <paths>`
  (never `npm run format`, which rewrites the whole tree).
- Tests run in Node without a DOM: logic that needs one belongs in `src/lib/`
  behind a pure function.
- `mcp-server/` and `copilot/` are separate packages with their own checks
  (`npm --prefix mcp-server run typecheck`, `npm --prefix copilot test`).

CI (`.github/workflows/ci.yml`) runs lint, typecheck, tests and a build on
every pull request; `.github/workflows/migrations.yml` replays every migration
on a clean database and runs every verify file.

## Database changes

- A schema change is a new numbered file `supabase/migrations/NNN_name.sql`
  (the next free number), plus a verify file `supabase/ci/verify-*.sql`
  wired into `migrations.yml`, plus a **Migration required** note in
  `CHANGELOG.md`, plus the TypeScript mirror of any SQL rule it changes.
- Every statement is guarded (`IF NOT EXISTS`, `CREATE OR REPLACE`, guarded
  constraints) so a file can run twice; files carry no `BEGIN`/`COMMIT`.
- A file that restates an earlier file's function says "apply in order,
  once".
- Row-level security is the enforcement point: never rely on the UI alone.

## Text and translations

- Every user-visible string lives in `messages/en.json`, `messages/ar.json`
  and `messages/ko.json` with the same keys; Arabic keeps the English
  string's ICU placeholders.
- Use logical (right-to-left safe) classes: `ms-`, `ps-`, `start-`,
  `text-start`.

## Docs and changelog

- User-visible changes go in `CHANGELOG.md` under **Unreleased**.
- Operating behaviour (settings, switches, self-hosting) goes in the module's
  guide under `docs/`.

## Releases

1. Gates green on the release commit: lint, typecheck, full test suite, and
   the migration replay with every verify file.
2. Production build **outside** the live tree, smoke-tested on a spare port.
3. Backup, then the release's migrations, then the atomic swap of the build;
   the previous build is kept for rollback, and the NAS copier is restarted.
4. Push `main`, so GitHub, the server and the live build match.

## Reporting problems

- Bugs and ideas: open an issue with the templates in this repository.
- Security issues: **never** in a public issue; follow
  [`.github/SECURITY.md`](.github/SECURITY.md).

## License

MIT, see [`LICENSE`](LICENSE).
