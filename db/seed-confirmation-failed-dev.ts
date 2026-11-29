/**
 * `db:seed:confirmation-failed` — a booking whose confirmation could not be sent, and has been
 * failing for 3 hours (issue #1239). One live offering on one boat with a single departure on a
 * day that it prints, and one comp booked onto it for a customer who gave only a phone number.
 *
 * The booking goes through the real confirm, `confirmCompedBooking`, with a sender that fails and a
 * clock set 3 hours back, so it gets its failure time the way a real failed send gives it. The seed
 * then reads the row back and exits non-zero unless it has a `confirmationFailedAt` and no
 * `confirmationSentAt`. It is a comp (nothing due), so no money moves and Stripe is not involved.
 *
 * The sight: run one tick (`docs/RUNNING.md`, "Run one tick by hand"). The retry is past its 2
 * hours, Twilio is not set up in dev so the text is only written to the console and does not count
 * as sent (DEC-170), and the reply carries `"confirmationsAlerted":1`. The admin text is in the dev
 * log. There is nothing to reset.
 *
 * It needs no other seed first. It runs beside the other seeds in either order: it uses its own
 * ids and the first day its boat has nothing on.
 *
 *   npm run db:seed:confirmation-failed
 *   npm run db:seed:confirmation-failed -- --force   # bypass the local-DB guard
 *
 * Re-running is safe: the booking is written once, a second run finds it and runs the confirm again
 * with the failing sender, which sets the failure time again once the tick has cleared it.
 */
import { existsSync } from "node:fs";
import { PostgresRepository } from "../src/adapters/postgres-repository.js";
import { addDays, vesselDateOf } from "../src/config/tenant.js";
import type { Location, Offering, Reservation } from "../src/domain/entities.js";
import { asId } from "../src/domain/ids.js";
import { seedFleet } from "../src/import/resource-map.js";
import { confirmCompedBooking } from "../src/reservations/confirm-booking.js";
import { reservationDemo, seedInvoice } from "../src/reservations/seed-reservation.js";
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
const DEPARTURE = "13:30";
const HOURS_BACK = 3;

const demo = reservationDemo(vesselDateOf(new Date()));
const vesselId = asId<"VesselId">(demo.vesselId);
const offeringId = asId<"OfferingId">("offering-confirmation-failed-demo");
const locationId = asId<"LocationId">("location-confirmation-failed-demo");
const now = () => new Date().toISOString();
// The clock the confirm runs on: 3 hours ago, so the first failure is already past the retry's 2 hours.
const then = () => new Date(Date.now() - HOURS_BACK * 60 * 60_000).toISOString();

const location: Location = {
  id: locationId,
  name: "Confirmation Failed Demo Dock",
  pickupDescription: "Demo pickup — Flats East Bank",
  routeDescription: "Demo route — up the Cuyahoga and back",
};

const repo = PostgresRepository.fromConnectionString(url);
let failed = false;
try {
  await seedFleet(repo); // the boat must exist for the offering

  // One day this boat has nothing on, never a fixed one. A second run finds its own row and keeps
  // its day; a first run takes the first day from there on that this boat has nothing on.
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
    name: "Confirmation Failed Demo Cruise",
    status: "live",
    vesselIds: [vesselId],
    locationId,
    schedule: {
      seasonStart: date,
      seasonEnd: date,
      weekdays: [0, 1, 2, 3, 4, 5, 6],
      departureTimes: [DEPARTURE],
    },
    tripLengthMinutes: TRIP_MINUTES,
    basePriceCents: 49900,
    priceVariations: [],
    extraGuestPriceCents: 0,
  };
  await repo.saveLocation(location);
  await repo.saveOffering(offering);

  // The operator's comp, waiting to be confirmed: a phone number and no email, nothing due.
  const rowId = asId<"ReservationId">(`reservation-confirmation-failed-${date}`);
  if (!(await repo.getReservation(rowId))) {
    const row: Reservation = {
      id: rowId,
      eventId: null,
      source: "admin",
      customerName: "Confirmation Failed Demo",
      partySize: 2,
      phone: "216-555-0142",
      status: "pending",
      vesselId,
      date,
      time: DEPARTURE,
      offeringId,
      tripMinutes: TRIP_MINUTES,
      invoice: seedInvoice(0),
      updatedAt: now(),
    };
    await repo.saveReservation(row);
  }

  // The real confirm, with a sender whose text is refused and a clock 3 hours back.
  const outcome = await confirmCompedBooking(
    { repo, now: then, sendConfirmation: async () => false },
    rowId,
  );
  const row = await repo.getReservation(rowId);
  if (outcome !== "booked" && outcome !== "already") {
    console.error(`The booking did not confirm: ${outcome}`);
    failed = true;
  } else if (!row || row.confirmationFailedAt === undefined || row.confirmationSentAt !== undefined) {
    console.error(
      `The booking does not read as a failed confirmation: confirmationFailedAt ${row?.confirmationFailedAt}, ` +
        `confirmationSentAt ${row?.confirmationSentAt} (wanted a failure time and no sent time).`,
    );
    failed = true;
  } else {
    console.log(`✓ Confirmation failed (db: ${new URL(url).host}).`);
    console.log(`  booking    ${rowId}   ${DEPARTURE} on ${date}, phone only`);
    console.log(`  failed at  ${row.confirmationFailedAt}   (${HOURS_BACK} hours ago)`);
    console.log(`  look       run one tick: the reply has "confirmationsAlerted":1 and the admin text is in the dev log`);
  }
} finally {
  await repo.close();
}
if (failed) process.exit(1);
