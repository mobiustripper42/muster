/**
 * `db:seed:hold-minutes` — a paid trip holds its boat for its hold minutes (issue #1238), so the
 * departure after it cannot be sold into the turnaround. One live offering on one boat, a
 * 100-minute trip with 120 hold minutes and departures at 13:30, 15:15 and 15:30, on a single day
 * that it prints, with one paid 13:30 booking on it.
 *
 * On that day `/book` shows 13:30 taken, 15:15 not available (the paid trip holds the boat until
 * 15:30) and 15:30 available. Nothing in it is destructive, so there is no reset.
 *
 * The booking goes through the real confirm, `confirmCompedRow`, so the trip record gets its hold
 * minutes the way a payment gives them; the seed then reads the record back and exits non-zero when
 * it does not carry them. It is a comp (nothing due), so no money moves and Stripe is not involved.
 *
 * It needs no other seed first. It runs beside `npm run db:seed:reservation` in either order: its
 * day is past that seed's window and it uses its own ids.
 *
 *   npm run db:seed:hold-minutes
 *   npm run db:seed:hold-minutes -- --force   # bypass the local-DB guard
 *
 * Re-running is safe: the booking is written once and a second run reads it back.
 */
import { existsSync } from "node:fs";
import { PostgresRepository } from "../src/adapters/postgres-repository.js";
import { addDays, vesselDateOf } from "../src/config/tenant.js";
import type { Location, Offering, Reservation } from "../src/domain/entities.js";
import { asId } from "../src/domain/ids.js";
import { seedFleet } from "../src/import/resource-map.js";
import { eventIdForSlot } from "../src/reservations/availability.js";
import { reservationDemo, seedInvoice } from "../src/reservations/seed-reservation.js";
import { confirmCompedRow } from "../src/reservations/write-booking.js";
import { DEFAULT_DATABASE_URL } from "./migrate.js";

if (existsSync(".env.local")) {
  const inlineDb = process.env.DATABASE_URL;
  process.loadEnvFile(".env.local");
  if (inlineDb) process.env.DATABASE_URL = inlineDb;
}

const args = process.argv.slice(2);
const url = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;

// Local-DB guard (mirrors db:seed:overlap): this writes synthetic rows.
const isLocal = /(?:@|\/\/)(?:localhost|127\.0\.0\.1)[:/]/.test(url);
if (!isLocal && !args.includes("--force")) {
  console.error(
    `Refusing: DATABASE_URL doesn't look local (${url.replace(/:[^:@/]*@/, ":***@")}).\n` +
      `This seed writes synthetic rows — run it against a local DB, or pass --force.`,
  );
  process.exit(1);
}

const TRIP_MINUTES = 100;
const HOLD_MINUTES = 120;
const PAID_TIME = "13:30";

const demo = reservationDemo(vesselDateOf(new Date()));
const vesselId = asId<"VesselId">(demo.vesselId);
const offeringId = asId<"OfferingId">("offering-hold-minutes-demo");
const locationId = asId<"LocationId">("location-hold-minutes-demo");
const now = () => new Date().toISOString();

const location: Location = {
  id: locationId,
  name: "Hold Minutes Demo Dock",
  pickupDescription: "Demo pickup — Flats East Bank",
  routeDescription: "Demo route — up the Cuyahoga and back",
};

const repo = PostgresRepository.fromConnectionString(url);
let failed = false;
try {
  await seedFleet(repo); // the boat must exist for the offering

  // One day, past the window `db:seed:reservation` books in (and past any season a sibling seed runs
  // that offering through), so the two worlds never share a day. A second run finds its own row and
  // keeps its day; a first run takes the first day from there on that this boat has nothing on, so
  // a trip someone else booked cannot lose the 13:30.
  const [events, reservations] = await Promise.all([repo.listEvents(), repo.listAllReservations()]);
  const ours = reservations.find((r) => r.offeringId === offeringId);
  let date = ours?.date ?? addDays(demo.window.end, 14);
  const taken = (day: string) =>
    events.some((e) => e.vesselId === vesselId && e.date === day) ||
    reservations.some((r) => r.vesselId === vesselId && r.date === day);
  if (!ours) while (taken(date)) date = addDays(date, 1);

  const offering: Offering = {
    id: offeringId,
    tenantId: asId<"TenantId">("tenant-brewboat"),
    name: "Hold Minutes Demo Cruise",
    status: "live",
    vesselIds: [vesselId],
    locationId,
    schedule: {
      seasonStart: date,
      seasonEnd: date,
      weekdays: [0, 1, 2, 3, 4, 5, 6],
      departureTimes: [PAID_TIME, "15:15", "15:30"],
    },
    tripLengthMinutes: TRIP_MINUTES,
    holdMinutes: HOLD_MINUTES,
    basePriceCents: 49900,
    priceVariations: [],
    extraGuestPriceCents: 0,
  };
  await repo.saveLocation(location);
  await repo.saveOffering(offering);

  // The operator's comp, waiting to be confirmed: nothing due, no payment started.
  const rowId = asId<"ReservationId">(`reservation-hold-minutes-${date}`);
  if (!(await repo.getReservation(rowId))) {
    const row: Reservation = {
      id: rowId,
      eventId: null,
      source: "admin",
      customerName: "Hold Minutes Demo",
      partySize: 2,
      status: "pending",
      vesselId,
      date,
      time: PAID_TIME,
      offeringId,
      holdMinutes: HOLD_MINUTES,
      tripMinutes: TRIP_MINUTES,
      invoice: seedInvoice(0),
      updatedAt: now(),
    };
    await repo.saveReservation(row);
  }

  const confirmed = await confirmCompedRow(repo, rowId, now);
  if (confirmed.outcome !== "booked" && confirmed.outcome !== "already") {
    console.error(`The 13:30 booking did not confirm: ${JSON.stringify(confirmed)}`);
    failed = true;
  } else {
    const event = await repo.getEvent(eventIdForSlot(vesselId, date, PAID_TIME));
    if (event?.holdMinutes !== HOLD_MINUTES || event.durationMinutes !== TRIP_MINUTES) {
      console.error(
        `The 13:30 trip record does not carry its hold minutes: holdMinutes ${event?.holdMinutes}, ` +
          `durationMinutes ${event?.durationMinutes} (wanted ${HOLD_MINUTES} and ${TRIP_MINUTES}).`,
      );
      failed = true;
    } else {
      console.log(`✓ Hold minutes (db: ${new URL(url).host}).`);
      console.log(`  day        ${date}   ${demo.vesselName}, ${TRIP_MINUTES}-minute trip, ${HOLD_MINUTES} hold minutes`);
      console.log(`  paid       ${PAID_TIME}   holds the boat until 15:30`);
      console.log(`  look       /book on ${date}: 13:30 taken, 15:15 not available, 15:30 available`);
    }
  }
} finally {
  await repo.close();
}
if (failed) process.exit(1);
