/** Steps one run takes before it stops; a resumed wait starts again. */
export const MAX_RUN_STEPS = 100;
/** Webhook calls of one run (each may take 10 s), its waits included. */
export const MAX_RUN_WEBHOOKS = 10;
/** Runs of one workspace parked at a wait at the same time. */
export const MAX_PENDING_RUNS = 5_000;
