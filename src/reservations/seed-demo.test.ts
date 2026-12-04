/**
 * The demo week (issue #1316). `demoPlan` is the week's facts as a plain list, placed from today;
 * `loadDemoWeek` builds them through the repository's interface, so the in-memory repository here
 * holds the same week the dev database does after `npm run db:reset:dev -- --seeds demo`.
 *
 * AC3 to AC7 read one load of the week on a Monday, with the clock at 10:00 vessel-local. AC4
 * loads its own copy, because it runs a tick and a tick writes asks the AC3 read must not see.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { FakePaymentPort } from "../adapters/fake-payment.js";
import { InMemoryRepository } from "../adapters/in-memory-repository.js";
import { buildGratuityPayroll } from "../admin/gratuity-payroll.js";
import { currentPeriod } from "../admin/pay-periods.js";
import { buildPayrollReport } from "../admin/payroll.js";
import { tick } from "../builder/tick.js";
import {
  addDays,
  PAY_PERIOD_ANCHOR,
  vesselDateOf,
  zonedWallClockToInstant,
} from "../config/tenant.js";
import { canonicalizePhone } from "../customers/identity.js";
import type { Seat, Shift } from "../domain/entities.js";
import type { ReservationId, RoleTypeId, VesselId } from "../domain/ids.js";
import { seedFleet } from "../import/resource-map.js";
import type { Repository } from "../ports/repository.js";
import { dueNowCents } from "./payment-config.js";
import { demoPlan, loadDemoWeek, type DemoPlan, type DemoWeek } from "./seed-demo.js";

const MONDAY = "2027-01-11";
/** 10:00 vessel-local on the Monday — inside the ask window, five days before the busy Saturday. */
const NOW = zonedWallClockToInstant(MONDAY, "10:00").toISOString();

/** The four Brew departures the busy Saturday runs on each of Brew 2, Brew 3 and Brew 4. */
const BUSY_TIMES = ["13:30", "15:30", "17:30", "19:30"];

/**
 * The crew ids and names `db/seed-crewapp-dev.ts` and `db/seed-atrisk-dev.ts` write. Copied here
 * because both files open a database connection when imported.
 */
const STANDARD_CREW_IDS = new Set([
  "crew-quint",
  "crew-hooper",
  "crew-gilly",
  "crew-dooley",
  "crew-ar-declined",
  "crew-ar-silent",
  "crew-ar-bailer",
  "crew-ar-sub",
  "crew-ar-lapsing",
  "crew-ar-claimant",
  "crew-ar-warm-no",
  "crew-ar-warm-ghost",
  "crew-ar-barrel",
]);
const STANDARD_CREW_NAMES = new Set(
  [
    "Quint",
    "Hooper",
    "Gilly",
    "Dooley",
    "Lance",
    "Gardner",
    "Cody",
    "Marisol",
    "Gus",
    "Petra",
    "Dale",
    "Tessa",
    "Bram",
  ].map((n) => n.toLowerCase()),
);

/** `+1 NXX 555 0100`–`0199` after canonicalizing: the range reserved for fiction. */
const FICTIONAL_PHONE = /^\+1[2-9]\d{2}55501\d{2}$/;
function isFictionalPhone(raw: string): boolean {
  const c = canonicalizePhone(raw);
  return c.ok && FICTIONAL_PHONE.test(c.phone);
}

interface Loaded {
  repo: InMemoryRepository;
  plan: DemoPlan;
  week: DemoWeek;
}

async function loadMondayWeek(): Promise<Loaded> {
  const repo = new InMemoryRepository();
  const plan = demoPlan(MONDAY);
  const week = await loadDemoWeek(repo, plan, { payments: new FakePaymentPort(), now: () => NOW });
  return { repo, plan, week };
}

async function vesselName(repo: Repository, id: VesselId): Promise<string | undefined> {
  return (await repo.getVessel(id))?.name;
}

async function captainRoleId(repo: Repository): Promise<RoleTypeId | undefined> {
  return (await repo.listAllRoleTypes()).find((r) => r.name === "captain")?.id;
}

async function requiredSeats(repo: Repository, shift: Shift): Promise<Seat[]> {
  return (await repo.listSeatsForShift(shift.id)).filter((s) => s.kind === "required");
}

/** Every required seat has a Confirmed crew member on it. */
function fullyCrewed(seats: readonly Seat[]): boolean {
  return seats.length > 0 && seats.every((s) => s.state === "Confirmed" && s.assignedCrewMemberId !== undefined);
}

/** What has been paid on a reservation, refunds not netted: the sum of its payment rows. */
async function paidCents(repo: Repository, reservationId: ReservationId): Promise<number> {
  return (await repo.listPaymentsForReservation(reservationId)).reduce((n, p) => n + p.amountCents, 0);
}

// ── AC2: the busy Saturday is always the one coming up ─────────────────────────────────────────

describe("demoPlan places the busy Saturday", () => {
  const nameById = new Map<string, string>();
  beforeAll(async () => {
    const fleet = new InMemoryRepository();
    await seedFleet(fleet);
    for (const v of await fleet.listVessels()) nameById.set(String(v.id), v.name);
  });

  const cases: [string, string, string][] = [
    ["Monday", "2027-01-11", "2027-01-16"],
    ["Friday", "2027-01-15", "2027-01-16"],
    ["Saturday", "2027-01-16", "2027-01-23"],
  ];

  for (const [weekday, today, saturday] of cases) {
    it(`AC2: from a ${weekday}, the first Saturday after today is the busy one`, () => {
      expect(demoPlan(today).busySaturday).toBe(saturday);
    });

    it(`AC2: from a ${weekday}, the busy Saturday holds four trips on each of Brew 2, 3 and 4 and one X Shore tour`, () => {
      const plan = demoPlan(today);
      const onSaturday = plan.bookings.filter((b) => b.date === saturday);

      const brew = onSaturday
        .filter((b) => b.offeringId === plan.offerings.brew.id)
        .map((b) => `${nameById.get(String(b.vesselId))} ${b.time}`)
        .sort();
      const expected = ["Brew 2", "Brew 3", "Brew 4"].flatMap((n) => BUSY_TIMES.map((t) => `${n} ${t}`)).sort();
      expect(brew).toEqual(expected);

      const xShore = onSaturday.filter((b) => b.offeringId === plan.offerings.xShore.id);
      expect(xShore).toHaveLength(1);
      expect(nameById.get(String(xShore[0]!.vesselId))).toMatch(/^X Shore/);
    });
  }
});

// ── AC8: every name, phone and email is invented ───────────────────────────────────────────────

describe("demoPlan's people are invented", () => {
  const plan = demoPlan(MONDAY);

  it("AC8: every crew and customer phone is in the reserved 555-0100 to 0199 range", () => {
    expect(plan.crew.length).toBeGreaterThan(0);
    expect(plan.bookings.length).toBeGreaterThan(0);
    const phones = [...plan.crew.map((c) => c.phone), ...plan.bookings.map((b) => b.phone)];
    expect(phones.filter((p) => !isFictionalPhone(p))).toEqual([]);
  });

  it("AC8: every crew, admin and signer email ends in @example.com", () => {
    expect(plan.crew.length).toBeGreaterThan(0);
    expect(plan.todayGuests.length).toBeGreaterThan(0);
    const emails = [...plan.crew.map((c) => c.email), plan.admin.email, ...plan.todayGuests.map((g) => g.email)];
    expect(emails.filter((e) => !e.endsWith("@example.com"))).toEqual([]);
  });

  it("AC8: the admin is one of the crew", () => {
    expect(plan.admin.email).not.toBe("");
    expect(plan.crew.map((c) => c.email)).toContain(plan.admin.email);
  });

  it("AC8: no crew id or first name repeats one the standard dev world writes", () => {
    expect(plan.crew.length).toBeGreaterThan(0);
    expect(plan.crew.filter((c) => STANDARD_CREW_IDS.has(String(c.id)))).toEqual([]);
    // The standard world's crew go by one name each, so a demo crew member's first name is the clash.
    const firstName = (name: string) => name.trim().split(/\s+/)[0]!.toLowerCase();
    expect(plan.crew.filter((c) => STANDARD_CREW_NAMES.has(firstName(c.name)))).toEqual([]);
  });
});

// ── AC1, AC3, AC5, AC6, AC7, AC8: one load of the week ────────────────────────────────────────

describe("loadDemoWeek on an empty repository, on a Monday at 10:00", () => {
  let repo: InMemoryRepository;
  let plan: DemoPlan;
  let week: DemoWeek;
  beforeAll(async () => {
    ({ repo, plan, week } = await loadMondayWeek());
  });

  it("AC1: resolves with ids that name the open shift, the crewed shifts, today's trip and the two money bookings", async () => {
    expect(await repo.getShift(week.openShiftId)).not.toBeNull();
    expect(week.crewedShiftIds.length).toBeGreaterThan(0);
    for (const id of week.crewedShiftIds) expect(await repo.getShift(id)).not.toBeNull();
    expect(await repo.getEvent(week.todayEventId)).not.toBeNull();
    expect(await repo.getReservation(week.depositReservationId)).not.toBeNull();
    expect(await repo.getReservation(week.cancelledReservationId)).not.toBeNull();
    expect(week.adminEmail).toBe(plan.admin.email);
    expect(week.adminEmail).not.toBe("");
  });

  it("AC1: the Brew booking link opens /book on the Brew offering", async () => {
    const href = new URL(week.brewBookHref, "http://demo.invalid");
    expect(href.pathname).toBe("/book");
    expect(href.searchParams.get("offering")).toBe(String(plan.offerings.brew.id));
    expect(await repo.getOffering(plan.offerings.brew.id)).not.toBeNull();
  });

  // ── AC3 ──

  it("AC3: the busy Saturday has four shifts that are not cancelled: Brew 2, Brew 3, Brew 4 and one X Shore", async () => {
    const shifts = (await repo.listShifts()).filter((s) => s.date === plan.busySaturday && s.state !== "Cancelled");
    expect(shifts).toHaveLength(4);
    const names = await Promise.all(shifts.map((s) => vesselName(repo, s.vesselId)));
    expect(names.filter((n) => n?.startsWith("Brew")).sort()).toEqual(["Brew 2", "Brew 3", "Brew 4"]);
    expect(names.filter((n) => n?.startsWith("X Shore"))).toHaveLength(1);
  });

  it("AC3: the X Shore shift has its one seat Confirmed, Brew 2's and Brew 4's both seats, and all three are in crewedShiftIds", async () => {
    const shifts = (await repo.listShifts()).filter((s) => s.date === plan.busySaturday && s.state !== "Cancelled");
    const crewed: Shift[] = [];
    for (const s of shifts) {
      const name = await vesselName(repo, s.vesselId);
      const seats = await requiredSeats(repo, s);
      if (name?.startsWith("X Shore")) {
        expect(seats).toHaveLength(1);
        expect(fullyCrewed(seats)).toBe(true);
        crewed.push(s);
      } else if (name === "Brew 2" || name === "Brew 4") {
        expect(seats).toHaveLength(2);
        expect(fullyCrewed(seats)).toBe(true);
        crewed.push(s);
      }
    }
    expect(crewed).toHaveLength(3);
    for (const s of crewed) expect(week.crewedShiftIds).toContain(s.id);
  });

  it("AC3: Brew 3's shift is openShiftId, and its captain seat is Open with no ask on it", async () => {
    const open = await repo.getShift(week.openShiftId);
    expect(open).not.toBeNull();
    expect(open!.date).toBe(plan.busySaturday);
    expect(await vesselName(repo, open!.vesselId)).toBe("Brew 3");
    expect(week.crewedShiftIds).not.toContain(week.openShiftId);

    const captain = await captainRoleId(repo);
    const captainSeats = (await requiredSeats(repo, open!)).filter((s) => s.role === captain);
    expect(captainSeats).toHaveLength(1);
    expect(captainSeats[0]!.state).toBe("Open");
    expect(await repo.listAsksForSeat(captainSeats[0]!.id)).toEqual([]);
  });

  // ── AC5 ──

  it("AC5: today has exactly one trip, todayEventId, an X Shore tour at 18:30 whose one seat is Confirmed", async () => {
    const todays = (await repo.listEvents()).filter((e) => e.date === MONDAY);
    expect(todays).toHaveLength(1);
    const event = todays[0]!;
    expect(event.id).toBe(week.todayEventId);
    expect(await vesselName(repo, event.vesselId)).toMatch(/^X Shore/);
    expect(event.time).toBe("18:30");

    const shift = (await repo.listShifts()).find((s) => s.state !== "Cancelled" && s.eventIds.includes(event.id));
    expect(shift).toBeDefined();
    const seats = await requiredSeats(repo, shift!);
    expect(seats).toHaveLength(1);
    expect(fullyCrewed(seats)).toBe(true);
    expect(week.crewedShiftIds).toContain(shift!.id);
  });

  it("AC5: today's booking has six adult guests with different names, all signed and none checked in", async () => {
    const booked = (await repo.listReservationsForEvent(week.todayEventId)).filter((r) => r.status === "booked");
    expect(booked).toHaveLength(1);
    const guests = await repo.listGuestsForReservation(booked[0]!.id);
    expect(guests).toHaveLength(6);
    expect(guests.filter((g) => g.signedAt === undefined)).toEqual([]);
    expect(guests.filter((g) => g.checkedIn !== undefined)).toEqual([]);
    expect(guests.filter((g) => g.isMinor)).toEqual([]);
    const names = guests.map((g) => g.name.trim().toLowerCase());
    expect(new Set(names).size).toBe(6);
    // The six who sign are the plan's six, so AC8 reads their names and emails from the plan.
    expect(names.sort()).toEqual(plan.todayGuests.map((g) => g.name.trim().toLowerCase()).sort());
  });

  // ── AC6 ──

  describe("the pay period before today's", () => {
    const thisPeriod = currentPeriod(PAY_PERIOD_ANCHOR, MONDAY);
    const last = currentPeriod(PAY_PERIOD_ANCHOR, addDays(thisPeriod.start, -1));

    async function crewedShiftsInLastPeriod(): Promise<Shift[]> {
      const out: Shift[] = [];
      for (const s of await repo.listShifts()) {
        if (s.state === "Cancelled" || s.date < last.start || s.date > last.end) continue;
        if (fullyCrewed(await requiredSeats(repo, s))) out.push(s);
      }
      return out;
    }

    it("AC6: at least two crewed shifts finished, each confirmed crew member with a punch in and out that day", async () => {
      const punches = await repo.listAllTimePunches();
      const punched: Shift[] = [];
      for (const s of await crewedShiftsInLastPeriod()) {
        const crewIds = (await requiredSeats(repo, s)).map((seat) => seat.assignedCrewMemberId!);
        const everyonePunched = crewIds.every((id) =>
          punches.some(
            (p) =>
              p.crewMemberId === id &&
              p.outAt !== null &&
              Date.parse(p.outAt) > Date.parse(p.inAt) &&
              vesselDateOf(new Date(p.inAt)) === s.date,
          ),
        );
        if (everyonePunched) punched.push(s);
      }
      expect(punched.length).toBeGreaterThanOrEqual(2);
    });

    it("AC6: a gratuity on one of those trips was written by its booking's own confirm step", async () => {
      const eventIds = new Set((await crewedShiftsInLastPeriod()).flatMap((s) => s.eventIds.map(String)));
      const confirmed = [];
      for (const g of await repo.listAllGratuities()) {
        if (!eventIds.has(String(g.eventId))) continue;
        const r = await repo.getReservation(g.reservationId);
        if (
          r?.status === "booked" &&
          r.eventId === g.eventId &&
          g.amountCents > 0 &&
          g.amountCents === r.invoice?.gratuityCents &&
          (await paidCents(repo, r.id)) > 0
        ) {
          confirmed.push(g);
        }
      }
      expect(confirmed.length).toBeGreaterThanOrEqual(1);
    });

    it("AC6: the payroll builders return non-zero hours and a non-zero tip split for that period", async () => {
      const window = { from: last.start, to: last.end };
      const hours = await buildPayrollReport(repo, window);
      expect(hours.reduce((n, r) => n + r.minutes, 0)).toBeGreaterThan(0);
      const tips = await buildGratuityPayroll(repo, window);
      expect(tips.totalCents).toBeGreaterThan(0);
      expect(tips.rows.reduce((n, r) => n + r.tipCents, 0)).toBeGreaterThan(0);
    });
  });

  // ── AC7 ──

  it("AC7: at least one booked reservation is paid in full", async () => {
    const booked = (await repo.listAllReservations()).filter((r) => r.status === "booked");
    const paidInFull = [];
    for (const r of booked) {
      if (r.invoice && (await paidCents(repo, r.id)) === r.invoice.totalCents) paidInFull.push(r);
    }
    expect(paidInFull.length).toBeGreaterThanOrEqual(1);
  });

  it("AC7: exactly one booked reservation, depositReservationId, has paid the deposit with its balance due later than now", async () => {
    const config = await repo.getPaymentConfig();
    const onDeposit = [];
    for (const r of (await repo.listAllReservations()).filter((x) => x.status === "booked")) {
      if (!r.invoice) continue;
      const paid = await paidCents(repo, r.id);
      if (paid < r.invoice.totalCents && paid === dueNowCents(r.invoice.totalCents, config.depositCents)) {
        onDeposit.push(r);
      }
    }
    expect(onDeposit.map((r) => r.id)).toEqual([week.depositReservationId]);
    const balanceDueAt = onDeposit[0]!.balanceDueAt;
    expect(balanceDueAt).toBeDefined();
    expect(Date.parse(balanceDueAt!)).toBeGreaterThan(Date.parse(NOW));
  });

  it("AC7: exactly one reservation, cancelledReservationId, is cancelled, and its customer-cancel refund is whole and finished", async () => {
    const cancelled = (await repo.listAllReservations()).filter((r) => r.status === "cancelled");
    expect(cancelled.map((r) => r.id)).toEqual([week.cancelledReservationId]);
    const records = await repo.listRefundRecordsFor(week.cancelledReservationId);
    const finished = records.filter(
      (r) =>
        r.reason === "customer_cancel" &&
        r.state === "whole" &&
        r.finishedAt !== undefined &&
        r.movedCents > 0 &&
        r.movedCents === r.askedCents,
    );
    expect(finished).toHaveLength(1);
  });

  // ── AC8, through the load ──

  it("AC8: the crew loaded are the plan's crew, every customer loaded has an invented phone, and every signer's email is invented", async () => {
    const crew = await repo.listCrewMembers();
    expect(crew.length).toBeGreaterThan(0);
    expect(crew.map((c) => String(c.id)).sort()).toEqual(plan.crew.map((c) => String(c.id)).sort());
    const customers = await repo.listCustomers();
    expect(customers.length).toBeGreaterThan(0);
    expect(customers.filter((c) => !isFictionalPhone(c.phoneE164))).toEqual([]);

    const booked = (await repo.listReservationsForEvent(week.todayEventId)).filter((r) => r.status === "booked");
    expect(booked).toHaveLength(1);
    const withEmail = (await repo.listGuestsForReservation(booked[0]!.id)).filter((g) => g.email !== undefined);
    expect(withEmail.length).toBeGreaterThan(0);
    expect(withEmail.filter((g) => !g.email!.endsWith("@example.com"))).toEqual([]);
  });
});

// ── AC4: the 15-minute check asks for the open seat ───────────────────────────────────────────

describe("a tick on the fresh week", () => {
  it("AC4: asks crew for openShiftId's seat, and for no seat on a crewed shift", async () => {
    const { repo, week } = await loadMondayWeek();
    const result = await tick(repo, new Date(NOW));

    const shiftOfAsk: string[] = [];
    for (const ask of result.firedAsks) {
      const seat = await repo.getSeat(ask.seatId);
      shiftOfAsk.push(String(seat?.shiftId));
    }
    expect(shiftOfAsk).toContain(String(week.openShiftId));
    const crewed = new Set(week.crewedShiftIds.map(String));
    expect(shiftOfAsk.filter((id) => crewed.has(id))).toEqual([]);
  });
});
