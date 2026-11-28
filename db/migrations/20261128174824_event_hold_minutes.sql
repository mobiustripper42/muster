-- 20261128174824_event_hold_minutes.sql — event_hold_minutes
-- Timestamp-named per DEC-121. Applied in filename order by db/migrate.ts.


-- A booked trip holds its boat for its hold minutes, not its trip time (issue #1238, DEC-161).
--
-- `events.hold_minutes` is the booking's own `reservations.hold_minutes`, copied onto the trip
-- record when a payment lands, next to `duration_minutes` and never in place of it: the shift's
-- end and the crew card still read the trip time.
--
-- Null ⇒ measured as before, by the trip time and then the standing 100. Every Xola import stays
-- null. No backfill: nothing is live. Additive; `if not exists` for idempotent re-runs.

alter table events add column if not exists hold_minutes integer;
