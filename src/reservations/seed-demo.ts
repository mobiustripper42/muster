/**
 * The demo week (issue #1316) — one named seed that builds a peak-July-shaped week on an emptied
 * dev database, placed so the busy Saturday is always the one coming up.
 *
 * `demoPlan` is the week's facts as a plain list, pure: no clock, no repository. `loadDemoWeek`
 * builds them through the repository's interface, so the same code fills the dev database
 * (`db/seed-demo.ts`, run by `npm run db:reset:dev -- --seeds demo`) and the in-memory one the
 * tests use. It runs once on an emptied database and is not made safe to run twice: the reset is
 * the re-run.
 *
 * **Nothing is written by hand that a real path writes.** Every booking is made by
 * `bookForCustomer` and paid through `confirmBookingFromIntent` on the fake payment provider, so
 * each reservation, payment, gratuity, event and shift row is the one the app itself would write.
 * The cancelled booking goes through `cancelByCustomer`. Crew go on seats through `overrideSeat`
 * and the six guests sign through `signAndSave`. What the seed writes itself is what no real path
 * writes for a demo: the fleet, the crew, the offerings, the waiver, the time punches.
 *
 * Every name, phone number and email below is invented. A phone is in the range reserved for
 * fiction (`+1 NXX 555 0100` to `0199`) and an email ends `@example.com`.
 */
import { currentPeriod } from "../admin/pay-periods.js";
import { overrideSeat } from "../asks/ask-loop.js";
import { CALL_LEAD_MINUTES, earliestScheduledStart, shiftEndFromEvents } from "../builder/derive.js";
import { signAndSave } from "../checkin/signing.js";
import {
  addDays,
  mondayZeroWeekday,
  PAY_PERIOD_ANCHOR,
  vesselDateOf,
  zonedWallClockToInstant,
} from "../config/tenant.js";
import type { CrewMember, Event, Offering, PriceVariation, Reservation, Shift } from "../domain/entities.js";
import { asId } from "../domain/ids.js";
import type {
  CrewMemberId,
  EventId,
  OfferingId,
  ReservationId,
  RoleTypeId,
  ShiftId,
  VesselId,
} from "../domain/ids.js";
import { BREWBOAT_TENANT, seedFleet } from "../import/resource-map.js";
import type { PaymentPort } from "../ports/payment.js";
import type { Repository } from "../ports/repository.js";
import { bookHref } from "./availability-screen.js";
import { balanceDates } from "./availability.js";
import { confirmBookingFromIntent } from "./confirm-booking.js";
import { cancelByCustomer, customerCancelQuote } from "./customer-cancel.js";
import { bookForCustomer } from "./operator-booking.js";
import { dueNowCents } from "./payment-config.js";
import { demoBookingCode } from "./seed-reservation.js";

/** The Saturday price, used by both offerings: $50 over the base fare, Mon=0 so Saturday is 5. */
export const SATURDAY_PLUS_50: PriceVariation = {
  label: "Saturday",
  applies: { kind: "weekdays", weekdays: [5] },
  adjustment: { kind: "flatCents", deltaCents: 5000 },
};

export interface DemoCrew {
  id: CrewMemberId;
  name: string;
  phone: string;
  email: string;
  ratings: RoleTypeId[];
}

export interface DemoBooking {
  offeringId: OfferingId;
  vesselId: VesselId;
  date: string;
  time: string;
  guestCount: number;
  customerName: string;
  phone: string;
  money: "paid" | "deposit" | "cancelled";
}

export interface DemoGuest {
  name: string;
  dob: string;
  email: string;
}

export interface DemoPlan {
  todayISO: string;
  busySaturday: string;
  crew: DemoCrew[];
  admin: { email: string };
  offerings: { brew: Offering; xShore: Offering };
  bookings: DemoBooking[];
  todayGuests: DemoGuest[];
}

export interface DemoWeek {
  openShiftId: ShiftId;
  crewedShiftIds: ShiftId[];
  todayEventId: EventId;
  depositReservationId: ReservationId;
  cancelledReservationId: ReservationId;
  adminEmail: string;
  brewBookHref: string;
}

// ── The week's facts ──────────────────────────────────────────────────────────────────────────

const CAPTAIN = asId<"RoleTypeId">("role-captain");
const MATE = asId<"RoleTypeId">("role-mate");
const vessel = (id: string): VesselId => asId<"VesselId">(id);
const BREW_1 = vessel("vessel-brew-1");
const BREW_2 = vessel("vessel-brew-2");
const BREW_3 = vessel("vessel-brew-3");
const BREW_4 = vessel("vessel-brew-4");
const X_SHORE_1 = vessel("vessel-x-shore-1");
const X_SHORE_2 = vessel("vessel-x-shore-2");

const LOCATION_ID = asId<"LocationId">("location-demo-dock");
const BREW_OFFERING_ID = asId<"OfferingId">("offering-demo-brew");
const X_SHORE_OFFERING_ID = asId<"OfferingId">("offering-demo-x-shore");

/** The tip every demo booking pays: the 20% tier both offerings carry. */
const TIP_BPS = 2000;

/**
 * Crew as `[first, last, role]`. About six captains and five mates, and one office hand who is the
 * admin and holds no rating, so no ask and no seat ever reaches them. A captain is rated for both
 * roles, as the real roster is; a mate for the one.
 */
const CREW_ROWS: readonly (readonly [string, string, "captain" | "mate" | "office"])[] = [
  ["Marlow", "Fenwick", "captain"],
  ["Odalys", "Brandt", "captain"],
  ["Teague", "Holloway", "captain"],
  ["Ines", "Valdez-Orme", "captain"],
  ["Corwin", "Ashby", "captain"],
  ["Rosalind", "Tuck", "captain"],
  ["Pike", "Danvers", "mate"],
  ["Lorelei", "Quist", "mate"],
  ["Bastien", "Roark", "mate"],
  ["Wilhelmina", "Cho-Ellery", "mate"],
  ["Tobias", "Merrow", "mate"],
  ["Sloane", "Ridgeway", "office"],
];

/** The six who sign for today's tour: each a different adult, born long enough ago to be one. */
const TODAY_GUESTS: readonly DemoGuest[] = [
  { name: "Amara Linden", dob: "1985-03-14", email: "amara.linden@example.com" },
  { name: "Bertrand Lowe", dob: "1979-11-02", email: "bertrand.lowe@example.com" },
  { name: "Celeste Marlowe", dob: "1991-07-22", email: "celeste.marlowe@example.com" },
  { name: "Dorian Pryce", dob: "1988-01-30", email: "dorian.pryce@example.com" },
  { name: "Elowen Tarr", dob: "1994-09-09", email: "elowen.tarr@example.com" },
  { name: "Fenn Alcott", dob: "1982-05-17", email: "fenn.alcott@example.com" },
];

/** Customers who book. One name per booking, in order; the pool is longer than the week. */
const CUSTOMER_NAMES: readonly string[] = [
  "Hollis Brandvold",
  "Verity Oyelaran",
  "Dunstan Pell",
  "Mireille Tavares",
  "Ansel Rourke",
  "Calla Whitcombe",
  "Peregrine Oakes",
  "Soledad Marchetti",
  "Fitzgerald Lund",
  "Odette Varga",
  "Barnaby Ketterman",
  "Lucinda Aldous",
  "Thaddeus Moro",
  "Perpetua Hale",
  "Emeric Dunmore",
  "Philippa Strand",
  "Casimir Doyle",
  "Rosamund Teague",
  "Leopold Vance",
  "Anneliese Rook",
  "Ignatius Bell",
  "Saoirse Penhallow",
  "Cormac Ashdown",
  "Delphine Okafor-Lind",
  "Evander Quill",
  "Marisela Thorne",
  "Ottoline Gray",
  "Raphael Westerfield",
  "Winifred Crane",
  "Jory Blackwood",
  "Henrietta Sloan",
  "Tavish Moreno",
];

/** `+1 NXX 555 01YY` — YY from `n`, which stays under 100 for this week. */
function fictionalPhone(area: string, n: number): string {
  return `${area}-555-01${String(n).padStart(2, "0")}`;
}

/** The first Saturday strictly after `todayISO`: a Saturday today is not the busy one. */
function firstSaturdayAfter(todayISO: string): string {
  const SATURDAY = 5; // Mon=0 … Sun=6
  const ahead = (SATURDAY - mondayZeroWeekday(todayISO) + 7) % 7;
  return addDays(todayISO, ahead === 0 ? 7 : ahead);
}

const RATINGS_BY_ROLE = { captain: [CAPTAIN, MATE], mate: [MATE], office: [] } as const;

function crewFor(): DemoCrew[] {
  return CREW_ROWS.map(([first, last, role], i) => ({
    id: asId<"CrewMemberId">(`crew-demo-${first.toLowerCase()}`),
    name: `${first} ${last}`,
    phone: `+1216555${String(100 + i).padStart(4, "0")}`,
    email: `${first.toLowerCase()}.${last.toLowerCase().replace(/[^a-z]/g, "")}@example.com`,
    ratings: [...RATINGS_BY_ROLE[role]],
  }));
}

/** The Brew boat offering the Brew booking link opens. Seasons reach from before last pay period to past the deposit booking. */
function brewOffering(seasonStart: string, seasonEnd: string): Offering {
  return {
    id: BREW_OFFERING_ID,
    tenantId: BREWBOAT_TENANT,
    name: "Brew Boat Party Boats with Captain",
    status: "live",
    vesselIds: [BREW_1, BREW_2, BREW_3, BREW_4],
    locationId: LOCATION_ID,
    schedule: {
      seasonStart,
      seasonEnd,
      weekdays: [0, 1, 2, 3, 4, 5, 6],
      departureTimes: ["11:30", "13:30", "15:30", "17:30", "19:30"],
    },
    tripLengthMinutes: 100,
    holdMinutes: 120,
    basePriceCents: 49900,
    priceVariations: [SATURDAY_PLUS_50],
    includedGuestCount: 12,
    extraGuestPriceCents: 4000,
    // One tier, 20%: the demo books at it and the crew's tips come out of it.
    gratuityKinds: [{ kind: "pre", tiersBps: [TIP_BPS], defaultBps: TIP_BPS, required: true }],
  };
}

/** The X Shore tour: up to six guests (the boats' cap), no tip tier named, so it takes the default tiers. */
function xShoreOffering(seasonStart: string, seasonEnd: string): Offering {
  return {
    id: X_SHORE_OFFERING_ID,
    tenantId: BREWBOAT_TENANT,
    name: "2-Hour Private X Shore Tour",
    status: "live",
    vesselIds: [X_SHORE_1, X_SHORE_2],
    locationId: LOCATION_ID,
    schedule: {
      seasonStart,
      seasonEnd,
      weekdays: [0, 1, 2, 3, 4, 5, 6],
      departureTimes: ["11:00", "13:30", "16:00", "18:30"],
    },
    tripLengthMinutes: 120,
    holdMinutes: 150,
    basePriceCents: 49900,
    priceVariations: [SATURDAY_PLUS_50],
    extraGuestPriceCents: 0,
  };
}

/** The week's facts, placed relative to `todayISO`. Pure: no clock, no repository. */
export function demoPlan(todayISO: string): DemoPlan {
  const busySaturday = firstSaturdayAfter(todayISO);
  const friday = addDays(busySaturday, -1);
  const sunday = addDays(busySaturday, 1);
  // A deposit exists only on a trip more than the balance window away (30 days by default), and
  // a customer can cancel only well outside the 14-day line: six and three Saturdays on.
  const depositDay = addDays(busySaturday, 42);
  const cancelledDay = addDays(busySaturday, 21);
  // The pay period before today's: payroll's file for it needs finished shifts with hours and tips.
  const thisPeriod = currentPeriod(PAY_PERIOD_ANCHOR, todayISO);
  const lastPeriod = currentPeriod(PAY_PERIOD_ANCHOR, addDays(thisPeriod.start, -1));
  const pastDayA = addDays(lastPeriod.start, 4);
  const pastDayB = addDays(lastPeriod.start, 10);

  const offerings = {
    brew: brewOffering(addDays(todayISO, -45), addDays(busySaturday, 60)),
    xShore: xShoreOffering(addDays(todayISO, -45), addDays(busySaturday, 60)),
  };

  const bookings: DemoBooking[] = [];
  const add = (
    offering: Offering,
    vesselId: VesselId,
    date: string,
    time: string,
    guestCount: number,
    money: DemoBooking["money"] = "paid",
  ): void => {
    const n = bookings.length;
    bookings.push({
      offeringId: offering.id,
      vesselId,
      date,
      time,
      guestCount,
      customerName: CUSTOMER_NAMES[n % CUSTOMER_NAMES.length]!,
      phone: fictionalPhone(["440", "216", "330"][n % 3]!, 20 + n),
      money,
    });
  };
  const { brew, xShore } = offerings;

  // Last pay period: two finished days, so payroll has hours and tips to total.
  add(brew, BREW_2, pastDayA, "13:30", 12);
  add(brew, BREW_2, pastDayA, "15:30", 14);
  add(xShore, X_SHORE_1, pastDayA, "13:30", 6);
  add(brew, BREW_3, pastDayB, "15:30", 12);
  add(brew, BREW_3, pastDayB, "17:30", 12);

  // The Friday before: five trips on two boats, most parties of 12 and a few bigger.
  add(brew, BREW_1, friday, "11:30", 12);
  add(brew, BREW_1, friday, "13:30", 14);
  add(brew, BREW_1, friday, "15:30", 12);
  add(brew, BREW_2, friday, "17:30", 16);
  add(brew, BREW_2, friday, "19:30", 12);

  // Today: one X Shore tour, the last departure, so the trip is still ahead in a daytime demo.
  add(xShore, X_SHORE_2, todayISO, "18:30", 6);

  // The busy Saturday: Brew 2, 3 and 4 with four trips each, and one X Shore tour.
  const sizes: Record<string, number[]> = {
    [String(BREW_2)]: [16, 12, 15, 12],
    [String(BREW_3)]: [12, 12, 12, 12],
    [String(BREW_4)]: [12, 12, 12, 12],
  };
  const busyTimes = ["13:30", "15:30", "17:30", "19:30"];
  for (const boat of [BREW_2, BREW_3, BREW_4]) {
    busyTimes.forEach((time, i) => add(brew, boat, busySaturday, time, sizes[String(boat)]![i]!));
  }
  add(xShore, X_SHORE_1, busySaturday, "16:00", 6);

  // The Sunday after.
  add(brew, BREW_3, sunday, "13:30", 12);
  add(brew, BREW_3, sunday, "15:30", 12);
  add(brew, BREW_4, sunday, "13:30", 12);
  add(brew, BREW_4, sunday, "17:30", 12);

  // The two bookings the money stops show: a deposit with its balance not yet due, and a
  // cancellation with its refund. Each on a boat of its own so neither crowds a busy day.
  add(brew, BREW_1, depositDay, "13:30", 12, "deposit");
  add(brew, BREW_1, cancelledDay, "15:30", 12, "cancelled");

  const crew = crewFor();
  const office = crew.find((c) => c.ratings.length === 0);
  if (!office) throw new Error("the demo crew has no office hand to be the admin");

  return {
    todayISO,
    busySaturday,
    crew,
    admin: { email: office.email },
    offerings,
    bookings,
    todayGuests: [...TODAY_GUESTS],
  };
}

// ── Building it ───────────────────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** Split `YYYY-MM-DD` into the three numbers the waiver form's selects send. */
function dobParts(dob: string): { year: number; month: number; day: number } {
  const [year, month, day] = dob.split("-").map(Number);
  return { year: year!, month: month!, day: day! };
}

interface DemoDeps {
  payments: PaymentPort;
  now: () => string;
}

/**
 * The clock one booking is made on: the load's own clock, or three days before the trip when the
 * trip is nearer than that. A booking made through the real step refuses a trip that has already
 * left, so a trip today or in the last pay period is booked as it would have been, ahead of time.
 */
function bookingClock(deps: DemoDeps, b: DemoBooking): () => string {
  const tripAt = zonedWallClockToInstant(b.date, b.time).getTime();
  const at = new Date(Math.min(Date.parse(deps.now()), tripAt - 3 * DAY_MS)).toISOString();
  return () => at;
}

/** Book one party, take its payment on the fake provider, and return the booked reservation. */
async function placeBooking(repo: Repository, deps: DemoDeps, b: DemoBooking): Promise<Reservation> {
  const now = bookingClock(deps, b);
  const booked = await bookForCustomer(
    repo,
    {
      offeringId: b.offeringId,
      vesselId: b.vesselId,
      date: b.date,
      time: b.time,
      guestCount: b.guestCount,
      gratuityBps: TIP_BPS,
      customerName: b.customerName,
      phone: b.phone,
      hasFlex: false,
    },
    now,
  );
  if (!booked.ok) {
    throw new Error(`demo booking refused (${booked.reason}): ${b.customerName} ${b.date} ${b.time} ${String(b.vesselId)}`);
  }
  let row = booked.reservation;
  if (b.money === "deposit") {
    // As a paid deposit leaves the row: only the deposit due now, the balance's dates frozen on it.
    const config = await repo.getPaymentConfig();
    const dates = balanceDates(b.date, b.time, config);
    row = {
      ...row,
      invoice: {
        ...row.invoice!,
        amountDueNowCents: dueNowCents(row.invoice!.totalCents, config.depositCents),
      },
      balanceDueAt: dates.dueAt,
      balanceReleaseAt: dates.releaseAt,
    };
  }
  const paymentIntentId = `pi_demo_${row.id}`;
  await repo.saveReservation({ ...row, paymentIntentIds: [paymentIntentId] });
  const outcome = await confirmBookingFromIntent(
    {
      repo,
      payments: deps.payments,
      now,
      alertPaidButUnbooked: async () => {},
      notifyCustomerSoldOut: async () => {},
      // The customer is marked as told, so a tick's retry has nothing to send. No text leaves the machine.
      sendConfirmation: async () => true,
    },
    { paymentIntentId, amountReceivedCents: row.invoice!.amountDueNowCents, currency: "usd", metadata: {} },
  );
  if (!outcome.handled || outcome.outcome !== "booked") {
    throw new Error(`demo booking did not confirm (${JSON.stringify(outcome)}): ${b.customerName} ${b.date} ${b.time}`);
  }
  const code = demoBookingCode(String(row.id));
  if (!(await repo.getBookingCode(code))) {
    await repo.saveBookingCode({ code, reservationId: row.id, createdAt: now() });
  }
  const confirmed = await repo.getReservation(row.id);
  if (!confirmed) throw new Error(`demo booking ${String(row.id)} vanished after it confirmed`);
  return confirmed;
}

/** Cancel one booking the way its customer does from the booking page, and require the refund to go through. */
async function cancelAsCustomer(repo: Repository, deps: DemoDeps, reservationId: ReservationId): Promise<void> {
  const reservation = await repo.getReservation(reservationId);
  const event = reservation?.eventId ? await repo.getEvent(reservation.eventId) : null;
  if (!reservation) throw new Error(`demo cancellation: reservation ${String(reservationId)} is missing`);
  const quote = customerCancelQuote({
    reservation,
    event,
    payments: await repo.listPaymentsForReservation(reservationId),
    now: new Date(deps.now()),
  });
  if (!quote) throw new Error(`demo cancellation: ${reservation.customerName}'s booking is not cancellable by its customer`);
  const outcome = await cancelByCustomer(
    // A seed texts nobody; a refund that fell short is caught by the throw below.
    { repo, now: deps.now, payments: deps.payments, alert: async () => {} },
    reservationId,
    { quotedCents: quote.refundCents, expectedRefundedCents: quote.expectedRefundedCents },
  );
  if (!outcome.ok) {
    throw new Error(`demo cancellation refused (${outcome.reason}): ${reservation.customerName}`);
  }
}

/** The six guests sign through the waiver's own step, on the event the booking sits on. */
async function signToday(repo: Repository, deps: DemoDeps, plan: DemoPlan, reservation: Reservation): Promise<void> {
  const now = deps.now();
  const template = await repo.getCurrentWaiverTemplate(now);
  if (!template) throw new Error("demo signing: no waiver version is in force");
  if (!reservation.eventId) throw new Error("demo signing: today's booking has no event");
  const ageOfMajority = (await repo.getCheckInConfig()).ageOfMajority;
  let n = 0;
  for (const guest of plan.todayGuests) {
    const signed = await signAndSave(
      repo,
      {
        reservationId: reservation.id,
        shownTemplateId: template.id,
        adult: { name: guest.name, legalNameConfirmed: true, dob: dobParts(guest.dob), email: guest.email, phone: "" },
        children: [],
        consent: true,
      },
      {
        eventId: reservation.eventId,
        template,
        ageOfMajority,
        today: vesselDateOf(new Date(now)),
        now,
        bookedReservationIds: [reservation.id],
        newId: () => `guest-demo-${String(reservation.id)}-${++n}`,
      },
    );
    if (!signed.ok) throw new Error(`demo signing refused (${signed.code}): ${guest.name}`);
  }
}

/** Instants a crewed shift's punch pair covers: call time to the end of the day's last trip. */
async function shiftWindow(repo: Repository, shift: Shift): Promise<{ inAt: string; outAt: string } | null> {
  const events: Event[] = [];
  for (const id of shift.eventIds) {
    const e = await repo.getEvent(id);
    if (e) events.push(e);
  }
  const first = earliestScheduledStart(events);
  const end = shiftEndFromEvents(events);
  if (!first || !end) return null;
  return { inAt: new Date(first.getTime() - CALL_LEAD_MINUTES * MINUTE_MS).toISOString(), outAt: end.toISOString() };
}

const TITLE_BY_ROLE = { captain: "Captain", mate: "Mate", office: "Office" } as const;

/** Crew, each rated one with a licence good for two years, and the admin among them. */
async function seedPeople(repo: Repository, plan: DemoPlan, deps: DemoDeps): Promise<DemoCrew> {
  const mmcExpiry = addDays(plan.todayISO, 730);
  const rowByName = new Map(CREW_ROWS.map((r) => [`${r[0]} ${r[1]}`, r]));
  for (const [i, c] of plan.crew.entries()) {
    const row = rowByName.get(c.name);
    await repo.saveCrewMember({
      id: c.id,
      name: c.name,
      phone: c.phone,
      email: c.email,
      ratings: c.ratings,
      status: "active",
      reliabilityScore: null,
      // The payroll file keys on a Gusto identity; an invented one lets the tips file import.
      ...(row
        ? {
            gusto: {
              firstName: row[0],
              lastName: row[1],
              title: TITLE_BY_ROLE[row[2]],
              employeeId: `DEMO-${String(i + 1).padStart(3, "0")}`,
            },
          }
        : {}),
    } satisfies CrewMember);
    if (c.ratings.length > 0) {
      await repo.saveCredential({
        id: asId<"CredentialId">(`cred-${String(c.id)}-mmc`),
        crewMemberId: c.id,
        type: "MMC",
        expiry: mmcExpiry,
      });
    }
  }
  const admin = plan.crew.find((c) => c.email === plan.admin.email);
  if (!admin) throw new Error(`the admin ${plan.admin.email} is not one of the demo crew`);
  await repo.saveAdmin({
    id: String(admin.id),
    handle: admin.name.split(" ")[0]!.toLowerCase(),
    name: admin.name,
    active: true,
    createdAt: deps.now(),
    deactivatedAt: null,
  });
  return admin;
}

/** The dock, the two offerings and a waiver in force, so the six can sign. */
async function seedCatalog(repo: Repository, plan: DemoPlan, admin: DemoCrew): Promise<void> {
  await repo.saveLocation({
    id: LOCATION_ID,
    name: "East Bank Dock",
    pickupDescription: "Meet at the East Bank dock, 30 minutes before your departure.",
    routeDescription: "Up the river and back.",
  });
  await repo.saveOffering(plan.offerings.brew);
  await repo.saveOffering(plan.offerings.xShore);
  const waiverFrom = `${addDays(plan.todayISO, -90)}T00:00:00.000Z`;
  await repo.postWaiverTemplate({
    id: asId<"WaiverTemplateId">("waiver-demo-v1"),
    version: "demo-v1",
    body: "Demo waiver. Nobody signs this for real.",
    effectiveFrom: waiverFrom,
    postedAt: waiverFrom,
    postedBy: String(admin.id),
  });
}

/** The next person in `pool` from `start` who is not already on a boat today, and where to start after them. */
function pickCrew(pool: readonly DemoCrew[], start: number, used: ReadonlySet<string>): { pick: DemoCrew; next: number } | null {
  for (let i = 0; i < pool.length; i++) {
    const candidate = pool[(start + i) % pool.length]!;
    if (!used.has(String(candidate.id))) return { pick: candidate, next: (start + i + 1) % pool.length };
  }
  return null;
}

/**
 * Crew every shift of the week but the deposit's and the cancelled booking's, and leave Brew 3's
 * captain seat on the busy Saturday open. One person is on one boat a day. Returns the shifts
 * every required seat of which now holds a Confirmed crew member.
 */
async function crewTheWeek(repo: Repository, plan: DemoPlan, deps: DemoDeps, openShift: Shift, shifts: readonly Shift[]): Promise<Shift[]> {
  const poolByRole = new Map<string, { pool: DemoCrew[]; next: number }>([
    [String(CAPTAIN), { pool: plan.crew.filter((c) => c.ratings.includes(CAPTAIN)), next: 0 }],
    [String(MATE), { pool: plan.crew.filter((c) => c.ratings.includes(MATE) && !c.ratings.includes(CAPTAIN)), next: 0 }],
  ]);
  const seatedAt = new Date(deps.now());
  const crewed: Shift[] = [];
  let usedOn = "";
  let used = new Set<string>();
  for (const shift of shifts) {
    if (shift.date !== usedOn) {
      usedOn = shift.date;
      used = new Set();
    }
    let full = true;
    for (const seat of (await repo.listSeatsForShift(shift.id)).filter((s) => s.kind === "required")) {
      if (shift.id === openShift.id && seat.role === CAPTAIN) {
        full = false;
        continue;
      }
      const rotation = poolByRole.get(String(seat.role));
      const found = rotation ? pickCrew(rotation.pool, rotation.next, used) : null;
      if (!rotation || !found) throw new Error(`the demo crew has no one left for ${String(seat.role)} on ${shift.date}`);
      rotation.next = found.next;
      const placed = await overrideSeat(repo, seat.id, found.pick.id, seatedAt);
      if (placed.code !== null) throw new Error(`demo crew placement refused (${placed.code}): ${found.pick.name}`);
      used.add(String(found.pick.id));
    }
    if (full) crewed.push(shift);
  }
  return crewed;
}

/** The last pay period's finished shifts: each person on them clocked in and out that day. */
async function punchLastPeriod(repo: Repository, plan: DemoPlan, crewed: readonly Shift[]): Promise<void> {
  const thisPeriod = currentPeriod(PAY_PERIOD_ANCHOR, plan.todayISO);
  const lastPeriod = currentPeriod(PAY_PERIOD_ANCHOR, addDays(thisPeriod.start, -1));
  for (const shift of crewed) {
    if (shift.date < lastPeriod.start || shift.date > lastPeriod.end) continue;
    const window = await shiftWindow(repo, shift);
    if (!window) continue;
    for (const seat of await repo.listSeatsForShift(shift.id)) {
      if (seat.kind !== "required" || seat.state !== "Confirmed" || !seat.assignedCrewMemberId) continue;
      await repo.saveTimePunch({
        id: asId<"TimePunchId">(`punch-demo-${String(shift.id)}-${String(seat.assignedCrewMemberId)}`),
        crewMemberId: seat.assignedCrewMemberId,
        inAt: window.inAt,
        outAt: window.outAt,
        shiftId: shift.id,
        origin: "crew",
        adminEditedAt: null,
      });
    }
  }
}

/** Build the whole week through the repository's interface, on an emptied database. */
export async function loadDemoWeek(repo: Repository, plan: DemoPlan, deps: DemoDeps): Promise<DemoWeek> {
  await seedFleet(repo);
  const admin = await seedPeople(repo, plan, deps);
  await seedCatalog(repo, plan, admin);

  // Every booking, chronologically, through the real steps.
  const ordered = [...plan.bookings].sort((a, z) => `${a.date} ${a.time}`.localeCompare(`${z.date} ${z.time}`));
  const placed = new Map<DemoBooking, Reservation>();
  for (const b of ordered) {
    const reservation = await placeBooking(repo, deps, b);
    placed.set(b, reservation);
    if (b.money === "cancelled") await cancelAsCustomer(repo, deps, reservation.id);
  }
  const moneyReservation = (money: DemoBooking["money"]): Reservation => {
    const hit = [...placed.entries()].find(([b]) => b.money === money);
    if (!hit) throw new Error(`the demo plan has no ${money} booking`);
    return hit[1];
  };

  // Today's tour: its six guests have signed, and nobody is ticked aboard.
  const todayBooking = plan.bookings.find((b) => b.offeringId === plan.offerings.xShore.id && b.date === plan.todayISO);
  const todayReservation = todayBooking ? placed.get(todayBooking) : undefined;
  if (!todayReservation?.eventId) throw new Error("the demo plan has no X Shore tour today");
  await signToday(repo, deps, plan, todayReservation);

  const lastDay = addDays(plan.busySaturday, 1);
  const shifts = (await repo.listShifts())
    .filter((s) => s.state !== "Cancelled" && s.date <= lastDay)
    .sort((a, z) => a.date.localeCompare(z.date) || String(a.vesselId).localeCompare(String(z.vesselId)));
  const openShift = shifts.find((s) => s.date === plan.busySaturday && s.vesselId === BREW_3);
  if (!openShift) throw new Error("the demo week has no Brew 3 shift on the busy Saturday");
  const crewed = await crewTheWeek(repo, plan, deps, openShift, shifts);
  await punchLastPeriod(repo, plan, crewed);

  return {
    openShiftId: openShift.id,
    crewedShiftIds: crewed.map((s) => s.id),
    todayEventId: todayReservation.eventId,
    depositReservationId: moneyReservation("deposit").id,
    cancelledReservationId: moneyReservation("cancelled").id,
    adminEmail: plan.admin.email,
    brewBookHref: bookHref({ offering: String(plan.offerings.brew.id) }),
  };
}
