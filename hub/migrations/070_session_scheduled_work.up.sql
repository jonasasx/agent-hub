-- change `compute-providers` (design D6, D11): the work a session left scheduled for later (a cron, ScheduleWakeup, `/loop`) as the agent reported it in
-- `session.scheduled`: [{id, cron, recurring, prompt}] (shared/src/protocol.ts ScheduledItem). NULL — never reported; `[]` — nothing is scheduled.
ALTER TABLE sessions ADD COLUMN scheduled_work jsonb;
