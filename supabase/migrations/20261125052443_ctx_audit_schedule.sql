-- Supabase only: the daily audit, run inside the database by Supabase Cron (plan B 1.1 and 1.5).
-- 14:00 UTC is 06:00 US Pacific in winter. PGlite has no pg_cron, so the tests call ctx.audit_run() directly.
create extension if not exists pg_cron;
select cron.schedule('ctx-daily-audit', '0 14 * * *', $$select ctx.audit_run()$$);
