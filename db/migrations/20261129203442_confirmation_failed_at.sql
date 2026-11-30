-- 20261129203442_confirmation_failed_at.sql — confirmation_failed_at
-- Timestamp-named per DEC-121. Applied in filename order by db/migrate.ts.

--
-- Issue #1239. When a booking's confirmation first failed to reach the customer. The tick retries a
-- booked trip with this set and no `confirmation_sent_at`, for 2 hours, then texts the admins and
-- clears it (`src/reservations/confirmation-retry.ts`).
--
-- Written only by `markConfirmationFailed` (only while the column is null) and
-- `clearConfirmationFailed`. It is not in `RESERVATION_COLUMNS`, so a whole-row save of a stale copy
-- can neither set nor clear it.
--
-- Additive: one nullable column, no default, no backfill (there are no existing bookings to backfill).
-- `text`, not `timestamptz`: ISO-8601 UTC, house style, same as `confirmation_sent_at` (see
-- 20260912115606_confirmation_sent_at.sql for why).
alter table reservations add column if not exists confirmation_failed_at text;
