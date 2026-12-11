> Read this file before changing this area.

### Staff alerts (`lib/staff-alerts/*`, migration 415)

Automatic WhatsApp messages to a staff member's personal number
(`member_whatsapp_numbers`, 414) when a rule's condition holds at its
check time. The rules are owners'/admins' (Settings → Staff alerts); the
operator doc is `docs/staff-alerts.md`.

- **One contract, three mirrors.** The lists, limits, defaults, error
  codes and API shapes live in `lib/staff-alerts/types.ts`.
  - 415's CHECK constraints, `validate.ts` and the Settings editor all
    restate them.
  - A list changes in all of them together: kinds, roles, placeholders,
    days, departments, limits.
  - `STAFF_ALERT_DEFAULTS` equals 415's column defaults.
- **Counting lives in SQL.** `private.staff_alert_people` decides who a
  rule covers and each person's count; preview and the queue both use
  it.
  - Calls restate 397's who-took-part rule (`pbx_call_work_times`). A
    change to one is a change to both.
  - It is set-based: one pass over the account's calls or messages in
    the window. Never a per-person subquery (the 217 lesson).
- **Writers.**
  - Rules are written by admins through RLS (rank ≥ 4, active account).
    A BEFORE trigger stamps `updated_by`/`updated_at` and refuses a
    personal or foreign number, a foreign template, and a 51st rule.
  - Runs and sends are written only by 415's service-role functions:
    - `staff_alert_claim_due` (the queue);
    - `staff_alert_claim_sends` (the hand-out);
    - `staff_alert_finish`;
    - `staff_alert_record_test` (tests).
  - No client role writes runs or sends.
- **Once per rule per day.** The claim is the `staff_alert_runs` primary
  key (rule, local date); only the call that inserted it queues. A check
  runs only inside `graceMinutes` after its moment, and only when the
  moment is at or after the rule's `updated_at`: a rule saved after
  today's check starts the next day.
- **At most once per message.**
  - A claimed send with no outcome after `sendingStaleMinutes` is failed
    `interrupted`, never resent.
  - An unclear gateway answer is failed `uncertain`.
  - Only a gateway that did not answer, or a transient refusal, is
    retried: `retry`, up to `maxAttempts`.
  - A queued warning older than `queueExpiryMinutes` is skipped
    `expired`.
- **Sending never touches the CRM's chats.** No contact, conversation or
  `messages` row is written. Sends go through `provider.ts`
  (`sendText` / `sendTemplate`) with channels from `loadChannels`; the
  module never touches a gateway or decrypts itself.
  - Linked-device numbers call `checkAutoStartAllowed` first: Team
    activity's daily new-chat limit, which fails open.
  - Meta numbers send only an approved Utility template of the account.
  - Personal numbers never send.
- **Tests and the time zone.**
  - "Send me a test" goes only to the caller's own number, at most
    `testsPerDay` per workspace, and is logged with `is_test`.
  - The workspace clock is `team_activity_settings.timezone`, else
    Asia/Dubai: `private.staff_alert_tz` in SQL and the API's zone
    helper. Change both.
- **Retention and privacy.** `staff_alert_claim_due` deletes sends and
  runs older than `retentionDays`. The tables are staff data in
  `lib/privacy/data-map.ts`.
- **Cron.** `scheduleStaffAlerts` in the automations cron runs every
  60 s: claim due, then up to 20 sends, sequentially, about 1 s apart
  per linked-device number.
