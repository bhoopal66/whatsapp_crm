-- ============================================================
-- 381: tasks created through the public API.
--
-- POST /api/v1/tasks (scope tasks:write) writes through
-- createSystemTask (src/lib/tasks/system.ts) with source 'api' and a
-- source_ref built from the request's idempotency key, so a retried
-- request finds the task it created instead of adding a second one
-- (085's UNIQUE (account_id, source, source_ref)). 'api' is a
-- service-role source like 'pbx', 'journey' and 'automation': the
-- tasks_insert policy still lets a member insert only 'manual' or
-- 'chat', and tasks_guard still checks every link and the assignee.
--
-- TASK_SOURCES in src/lib/tasks/types.ts lists the same values.
-- Re-runnable: the constraint is dropped and re-added with the full
-- list (every existing row already satisfies it).
-- Asserted by supabase/ci/verify-task-source-api.sql.
-- ============================================================

ALTER TABLE public.tasks DROP CONSTRAINT IF EXISTS tasks_source_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_source_check
  CHECK (source IN ('manual', 'pbx', 'journey', 'chat', 'automation', 'api'));
