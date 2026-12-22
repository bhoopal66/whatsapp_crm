> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Pipelines (`lib/pipelines/*`, migration 080)

Deal visibility follows the deal's **owner** (assignee, else creator),
not its contact: admins see all, leaders their own and their team's,
agents and viewers their own (`can_view_deal`, also the WITH CHECK on
insert/update). `deals.assigned_to` is a `profiles.id` but
`deals.user_id` an auth user id, so a person is carried as both
(`deal_owner()` in SQL, `PersonIds` in `lib/pipelines/owner.ts`).

A stage linked to a main chat tag (`pipeline_stages.auto_chat_tag_id`)
gets a deal opened by the `create_deals_for_chat_tag` trigger when a
chat *arrives* at that tag, or (138) the contact's open deal in that
pipeline (this chat's first, else the newest) moved there. The title is
`<name> · <sub-tag>`; a sub-tag change re-titles that deal but never
opens one, and only a title still in that generated shape is rewritten.
An unlinked tag moves nothing, and it never blocks the tag write
(failures are WARNINGs).
Automation/flow tagging fires it too. Links are written one stage at a
time, clears before sets (`stage-tag-links.ts`), because a partial
unique index allows one stage per tag per pipeline.

- 286: `deals_link_guard` (SECURITY INVOKER) asks RLS whether the caller can read a customer, chat, pipeline or stage a session sets or changes on a deal. Definer functions and the service role pass.
- 416: `deals.stage_entered_at` / `closed_at` are written only by `zz_deals_stage_dates` (BEFORE INSERT OR UPDATE, every role, the service role included: a written value is replaced). A stage move (any `stage_id` change) restamps; won/lost stamps `closed_at`, open clears it. `clock_timestamp()`, not `now()`. Deals from before 416 keep NULL until they next move or close; nothing is backfilled from `updated_at`. Named `zz_` to run after the other BEFORE triggers on deals: a new BEFORE trigger that changes `stage_id` or `status` must sort before it. `verify-deal-stage-dates.sql`.
- 461: `deals.next_step` (<= 200) / `next_step_due` (needs a step: CHECK) and `lost_reason` (CHECK list ↔ `LOST_REASONS` in `lib/pipelines/next-step.ts`, pinned by its test) / `lost_note` (<= 500). `deals_loss_reason_scope` (BEFORE INSERT OR UPDATE) clears the reason and note on any deal that is not lost, so a reopen forgets it; the API refuses a reason on a deal that is not lost rather than letting it be dropped. Free text: a PDPL erasure clears `next_step`, `next_step_due` and `lost_note` through `privacy_deal_text_erase` (registered in `privacy_extensions`); the reason stays (a fixed word). `verify-deal-next-step.sql`.
- 463: `sales_activities` (kind CHECK ↔ `ACTIVITY_KINDS` in `lib/pipelines/activities.ts`, pinned by its test; title 1-200, summary <= 2000; a deal, a contact or both, composite FKs to the same account, ON DELETE CASCADE). Visibility follows the deal (with no deal, the contact): the policies ask `deals` / `contacts`, never restate them. `private.sales_activities_stamp` (BEFORE INSERT) sets `created_by := auth.uid()` (NULL = the public API) and gives a deal's activity the deal's contact, refusing any other (so nobody files one customer's deal under another customer, whose PDPL export and erase would then carry it); the contact is the one at logging time, and a deal later moved to another customer keeps its older activities under the first. Agents and up insert; the author or admin+ deletes; no UPDATE grant. The v1 routes run as the service role, so they check the deal's and contact's account themselves and a key deletes only `created_by IS NULL` rows. PDPL: export and erase registered as `sales_activities` in `privacy_extensions`, covering the customer's deals too. `verify-sales-activities.sql`.
- 464: `deals.forecast_category` (CHECK list ↔ `FORECAST_CATEGORIES` in `lib/pipelines/forecast.ts`, pinned by its test; NULL = not set) and `pipeline_stages.win_probability` (0-100 CHECK, NULL = not set). Written by whoever may write the deal or stage (their own row rules). The board's weighted value uses `stageWinShare` (the stage's probability, else the old position guess); the v1 deal shows the category and `stage.win_probability`. Not tracked in `deal_history` (455's field CHECK is unchanged). `verify-deal-forecast.sql`.
- 465: `deal_contacts` (PK deal + contact; role CHECK ↔ `DEAL_CONTACT_ROLES` in `lib/pipelines/deal-contacts.ts`, pinned by its test; composite FKs to the same account, ON DELETE CASCADE). Read when the deal is (the policy asks `deals`); agents and up insert a contact they can see on a deal they can see, change a role or delete. `private.deal_contacts_stamp` sets `added_by := auth.uid()` (NULL = the API) and refuses an update that moves a row to another deal, contact or account (only the role changes). PDPL export and erase registered as `deal_contacts`. The v1 routes check the deal's and contact's account themselves. `verify-deal-contacts.sql`.
- 455: `deal_history` (stage, status, close_date, value changes; from/to as text) is written only by the AFTER trigger `deals_history_log` (its function `private.deals_history_log()`: SECURITY DEFINER, empty search_path, dates through `to_char` so they stay YYYY-MM-DD under any DateStyle; `changed_by` = `auth.uid()`, NULL for the service role, the person for a deal their own action makes, such as the chat tag Interested); clients only SELECT, and the policy asks `deals` (its own row rules decide). Ids, statuses, dates and amounts only: NOT_PERSONAL in `data-map.ts`; cascades with the deal. A new tracked field joins the trigger, the CHECK and `DEAL_HISTORY_FIELDS` (`lib/api/v1/deal-history.ts`) together. `verify-deal-history.sql`.
- 296: deal values are only added within one currency (`lib/currency-totals.ts`, `dashboard_open_deal_values()`); a deal without one is in the account's default, which `deals_default_currency` also writes on insert.
