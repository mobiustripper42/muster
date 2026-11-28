/**
 * Availability read model (11.1) — whole-boat mutex, DEC-108/109 amended.
 */
import { describe, expect, it } from "vitest";
import type {
  Block,
  Event,
  Offering,
  Reservation,
  Vessel,
} from "../domain/entities.js";
import { asId } from "../domain/ids.js";
import {
  canBook,
  deriveAvailability,
  deriveVirtualAvailability,
  eventIdForSlot,
  insideBookingCutoff,
  insuranceOnSale,
  isActiveMusterClaim,
  isSlotBlocked,
  slotIdentity,
} from "./availability.js";

const V = asId<"VesselId">("vessel-brew-2");

const ev = (id: string, over: Partial<Event> = {}): Event => ({
  id: asId<"EventId">(id),
  vesselId: V,
  date: "2026-07-04",
  time: "17:00",
  capacity: 12,
  status: "scheduled",
  source: "muster",
  ...over,
});

const res = (id: string, eventId: string, over: Partial<Reservation> = {}): Reservation => ({
  id: asId<"ReservationId">(id),
  eventId: asId<"EventId">(eventId),
  source: "muster",
  customerName: "Mary",
  partySize: 6,
  status: "booked",
  ...over,
});

describe("deriveAvailability — whole-boat mutex", () => {
  it("includes only scheduled Muster events; drops Xola + cancelled", () => {
    const out = deriveAvailability(
      [
        ev("m-open"),
        ev("x-boat", { source: "xola" }), // Xola event — never in the Muster funnel
        ev("m-cancelled", { status: "cancelled" }),
      ],
      [],
    );
    expect(out.map((a) => String(a.eventId))).toEqual(["m-open"]);
    expect(out[0]!.available).toBe(true);
  });

  it("available=false once the boat carries an active Muster reservation (mutex, not a seat count)", () => {
    const out = deriveAvailability(
      [ev("m1")],
      [res("r1", "m1", { partySize: 4 })], // party of 4 on a 12-cap boat...
    );
    // ...still UNAVAILABLE — the whole boat is taken, not "8 seats left" (the old
    // COI − Σ formula would wrongly re-offer it).
    expect(out[0]!.available).toBe(false);
  });

  it("a cancelled reservation does not claim the boat", () => {
    const out = deriveAvailability([ev("m1")], [res("r1", "m1", { status: "cancelled" })]);
    expect(out[0]!.available).toBe(true);
  });

  it("a Xola reservation never claims a Muster event", () => {
    const out = deriveAvailability([ev("m1")], [res("r1", "m1", { source: "xola" })]);
    expect(out[0]!.available).toBe(true);
  });

  it("a PENDING row is not a sold claim — the calendar shows it as nothing until 14.9 (14.3, SPEC §2.8.10)", () => {
    // `isActiveMusterClaim` is the one allow-list every slot reader (calendar, /book, block
    // impact) sits on. A pending row has no event (§2.8.2) and is not `booked`, so no slot is
    // `sold` for it. Rendering a LIVE pending row as `held` needs the row to name its slot,
    // which is 14.4's write and 14.9's read — this pins that it is never `sold` in the meantime.
    expect(isActiveMusterClaim(res("r1", "m1", { status: "pending", eventId: null }))).toBe(false);
    const out = deriveAvailability([ev("m1")], [res("r1", "m1", { status: "pending", eventId: null })]);
    expect(out[0]!.available).toBe(true);
  });

  it("surfaces price (DEC-112) when present, omits it when unpriced", () => {
    const [priced, free] = deriveAvailability(
      [ev("m1", { price: 49900 }), ev("m2")],
      [],
    );
    expect(priced!.price).toBe(49900);
    expect("price" in free!).toBe(false);
  });
});

describe("canBook — the whole-boat claim predicate", () => {
  const event = ev("m1", { capacity: 12 });

  it("true: unclaimed Muster event, party within the COI cap", () => {
    expect(canBook(event, [], 12)).toBe(true); // party == capacity is allowed
    expect(canBook(event, [], 1)).toBe(true);
  });

  it("false: the boat is already claimed by an active Muster reservation", () => {
    expect(canBook(event, [res("r1", "m1")], 2)).toBe(false);
  });

  it("false: party exceeds the boat's COI cap", () => {
    expect(canBook(event, [], 13)).toBe(false);
  });

  it("false: non-positive or non-integer party size", () => {
    expect(canBook(event, [], 0)).toBe(false);
    expect(canBook(event, [], -1)).toBe(false);
    expect(canBook(event, [], 2.5)).toBe(false);
  });

  it("false: not a sellable event (Xola, or cancelled)", () => {
    expect(canBook(ev("x", { source: "xola" }), [], 4)).toBe(false);
    expect(canBook(ev("c", { status: "cancelled" }), [], 4)).toBe(false);
  });

  it("a cancelled reservation on the boat does not block a new booking", () => {
    expect(canBook(event, [res("r1", "m1", { status: "cancelled" })], 4)).toBe(true);
  });
});

// ── Virtual availability read model (12.0, DEC-125) ──────────────────────────
// 2026-07-04 and 2026-07-11 are Saturdays (weekdayMon0 === 5); 2026-07-05 a Sunday (6),
// 2026-07-06 a Monday (0). RANGE spans both Saturdays.

const vessel = (over: Partial<Vessel> = {}): Vessel => ({
  id: V,
  name: "Brew 2",
  coiMaxPax: 12,
  manning: [],
  ...over,
});

const offering = (over: Partial<Offering> = {}): Offering => ({
  id: asId<"OfferingId">("off-1"),
  tenantId: asId<"TenantId">("brewboat"),
  name: "Sunset Cruise",
  status: "live",
  vesselIds: [V],
  locationId: asId<"LocationId">("loc-dock"),
  schedule: {
    seasonStart: "2026-06-01",
    seasonEnd: "2026-08-31",
    weekdays: [5], // Saturdays only
    departureTimes: ["13:30"],
  },
  basePriceCents: 49900,
  priceVariations: [],
  extraGuestPriceCents: 5000,
  ...over,
});

const RANGE = { start: "2026-07-01", end: "2026-07-15" };   // two Saturdays: 07-04, 07-11
const ONE_SAT = { start: "2026-07-01", end: "2026-07-05" }; // just 07-04

/** One Saturday, no blocks/events — the happy baseline; override per test. */
const base = {
  offerings: [offering()],
  vessels: [vessel()],
  dateRange: ONE_SAT,
  blocks: [] as Block[],
  events: [] as Event[],
  reservations: [] as Reservation[],
};

describe("deriveVirtualAvailability — the DEC-125 grid", () => {
  it("enumerates schedule × vessels × dates ∩ season, all available on empty state", () => {
    const out = deriveVirtualAvailability({ ...base, dateRange: RANGE });
    expect(out.map((s) => s.date)).toEqual(["2026-07-04", "2026-07-11"]);
    expect(
      out.every(
        (s) =>
          s.status === "available" &&
          s.capacity === 12 &&
          s.priceCents === 49900 &&
          s.time === "13:30" &&
          s.eventId === undefined,
      ),
    ).toBe(true);
  });

  it("sells the whole season with no marking step — ownership is gone (#688)", () => {
    // The offering's schedule says when. Nothing else gates. Before #688 this returned []
    // unless someone had hand-typed an allowlist row per boat per date via `db:own`.
    const out = deriveVirtualAvailability({
      offerings: [offering({ schedule: { seasonStart: "2026-05-01", seasonEnd: "2026-09-30", weekdays: [5], departureTimes: ["13:30"] } })],
      vessels: [vessel()],
      dateRange: { start: "2026-07-01", end: "2026-07-31" },
      blocks: [],
      events: [],
      reservations: [],
    });
    // Every Saturday in July, none of them marked anything.
    expect(out.map((s) => s.date)).toEqual([
      "2026-07-04",
      "2026-07-11",
      "2026-07-18",
      "2026-07-25",
    ]);
  });

  it("blocks are the only thing that takes a day off the market (#688)", () => {
    // Note the difference from the deleted owned-day mask: a block SURFACES the slot as
    // `blocked` — the operator can see they closed it. An unowned day vanished silently,
    // indistinguishable from a day the offering never scheduled.
    const out = deriveVirtualAvailability({
      ...base,
      dateRange: RANGE,
      blocks: [
        {
          id: asId<"BlockId">("blk-1"),
          kind: "vessel",
          vesselId: V,
          startDate: "2026-07-11",
          endDate: "2026-07-11",
        },
      ],
    });
    expect(out.map((s) => [s.date, s.status])).toEqual([
      ["2026-07-04", "available"],
      ["2026-07-11", "blocked"],
    ]);
  });

  it("only a live offering publishes a rule; draft + hidden emit nothing", () => {
    expect(
      deriveVirtualAvailability({ ...base, offerings: [offering({ status: "draft" })] }),
    ).toEqual([]);
    expect(
      deriveVirtualAvailability({ ...base, offerings: [offering({ status: "hidden" })] }),
    ).toEqual([]);
  });

  it("season start clips the window (season ∩ dateRange)", () => {
    const out = deriveVirtualAvailability({
      ...base,
      dateRange: RANGE,
      offerings: [
        offering({
          schedule: {
            seasonStart: "2026-07-05", // after the first Saturday
            seasonEnd: "2026-08-31",
            weekdays: [5],
            departureTimes: ["13:30"],
          },
        }),
      ],
    });
    expect(out.map((s) => s.date)).toEqual(["2026-07-11"]);
  });

  it("weekday mask drops an owned day the schedule doesn't run", () => {
    const out = deriveVirtualAvailability({
      ...base,
      offerings: [
        offering({
          schedule: {
            seasonStart: "2026-06-01",
            seasonEnd: "2026-08-31",
            weekdays: [5, 6], // Sat + Sun, never Mon
            departureTimes: ["13:30"],
          },
        }),
      ],
    });
    expect(out.map((s) => s.date)).toEqual(["2026-07-04", "2026-07-05"]); // Mon dropped
  });

  it("an Offering.vesselId with no matching vessel row is silently skipped", () => {
    const out = deriveVirtualAvailability({
      ...base,
      offerings: [offering({ vesselIds: [V, asId<"VesselId">("ghost-boat")] })],
    });
    // Only the real vessel yields slots; the unknown id can't be priced/capped → dropped.
    expect(out.every((s) => String(s.vesselId) === "vessel-brew-2")).toBe(true);
    expect(out.map((s) => s.date)).toEqual(["2026-07-04"]);
  });

  it("two live offerings on the same physical slot each emit a slot (no dedup; 12.1 guards materialization)", () => {
    const out = deriveVirtualAvailability({
      ...base,
      offerings: [
        offering({ id: asId<"OfferingId">("off-a"), basePriceCents: 49900 }),
        offering({ id: asId<"OfferingId">("off-b"), basePriceCents: 59900 }),
      ],
    });
    // Same (vessel, 2026-07-04, 13:30) from both offerings → two slots, distinct offeringId.
    expect(out).toHaveLength(2);
    expect(out.map((s) => String(s.offeringId)).sort()).toEqual(["off-a", "off-b"]);
    expect(out.map((s) => s.priceCents).sort()).toEqual([49900, 59900]);
  });

  it("one slot per departure time × vessel", () => {
    const V2 = asId<"VesselId">("vessel-brew-3");
    const out = deriveVirtualAvailability({
      ...base,
      offerings: [
        offering({ vesselIds: [V, V2], schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["13:30", "17:00"] } }),
      ],
      vessels: [vessel(), vessel({ id: V2, coiMaxPax: 6 })],
    });
    // 1 date × 2 vessels × 2 times = 4 slots
    expect(out).toHaveLength(4);
    expect(out.filter((s) => String(s.vesselId) === "vessel-brew-3").every((s) => s.capacity === 6)).toBe(true);
  });
});

describe("deriveVirtualAvailability — the hull is busy (#615, #691)", () => {
  const trip = (over: Partial<Offering> = {}) =>
    offering({
      tripLengthMinutes: 100,
      schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["13:30", "15:30"] },
      ...over,
    });
  const day = { ...base, offerings: [trip()], dateRange: ONE_SAT };

  it("hull-busy is `unavailable`, NOT `booked` — nobody bought this slot", () => {
    // The distinction is the operator's. `booked` means a reservation exists; the admin
    // calendar draws it as a card with the customer's name. A slot whose boat is merely out
    // on another trip has no reservation, and rendering it as `booked` put a phantom booking
    // on the calendar — two "Booked" cards on one boat where only one trip was sold.
    const out = deriveVirtualAvailability({
      ...day,
      events: [ev("x0", { source: "xola", date: "2026-07-04", time: "13:30" })],
    });
    expect(out.find((s) => s.time === "13:30")!.status).toBe("unavailable");
    // …and a REAL booking still reads `booked`.
    const real = deriveVirtualAvailability({
      ...day,
      events: [ev("m0", { date: "2026-07-04", time: "13:30", durationMinutes: 100 })],
      reservations: [res("r0", "m0")],
    });
    expect(real.find((s) => s.time === "13:30")!.status).toBe("booked");
  });

  it("an operator BLOCK outranks a busy hull — a blackout must not vanish (#694 review)", () => {
    // `unavailable` used to win, and the calendar hides those, so an operator block on a day
    // with an overlapping trip disappeared from the grid AND from the Blocked count. The
    // operator could not see their own blackout. A block is a deliberate act; it outranks a
    // fact about the boat.
    const out = deriveVirtualAvailability({
      ...day,
      events: [ev("xb", { source: "xola", date: "2026-07-04", time: "13:30" })],
      blocks: [
        {
          id: asId<"BlockId">("blk-day"),
          kind: "vessel",
          vesselId: V,
          startDate: "2026-07-04",
          endDate: "2026-07-04",
        },
      ],
    });
    // Every slot that day is blocked, including the one whose hull is also busy.
    expect(out.every((s) => s.status === "blocked")).toBe(true);
    expect(out.length).toBeGreaterThan(1);
  });

  it("a XOLA trip on the hull takes the slot off the market", () => {
    // The whole point of #615: an imported Xola booking was invisible to the funnel, so
    // Muster would happily sell a boat Xola had already sold.
    const out = deriveVirtualAvailability({
      ...day,
      events: [ev("x1", { source: "xola", date: "2026-07-04", time: "13:30" })],
    });
    const at1330 = out.find((s) => s.time === "13:30")!;
    expect(at1330.status).not.toBe("available");
    expect(out.find((s) => s.time === "15:30")!.status).toBe("available");
  });

  it("a Xola trip at 14:00 also takes out the 15:30 slot — overlap, not identity (#691)", () => {
    // 14:00 + 100min runs to 15:40, over the 15:30 departure. Different slot identity, so
    // the old exact-triple guard let this through.
    const out = deriveVirtualAvailability({
      ...day,
      events: [ev("x2", { source: "xola", date: "2026-07-04", time: "14:00" })],
    });
    expect(out.find((s) => s.time === "15:30")!.status).not.toBe("available");
  });

  it("a MUSTER booking blocks an overlapping slot too — same defect, either source", () => {
    const out = deriveVirtualAvailability({
      ...day,
      events: [ev("m1", { date: "2026-07-04", time: "14:00", durationMinutes: 100 })],
      reservations: [res("r1", "m1")],
    });
    expect(out.find((s) => s.time === "15:30")!.status).not.toBe("available");
  });

  it("a busy hull does not block the SAME offering on another vessel", () => {
    const V2 = asId<"VesselId">("vessel-brew-9");
    const out = deriveVirtualAvailability({
      ...day,
      offerings: [trip({ vesselIds: [V, V2] })],
      vessels: [vessel(), vessel({ id: V2 })],
      events: [ev("x3", { source: "xola", date: "2026-07-04", time: "13:30" })],
    });
    const at1330 = out.filter((s) => s.time === "13:30");
    expect(at1330.find((s) => String(s.vesselId) === "vessel-brew-9")!.status).toBe("available");
    expect(at1330.find((s) => String(s.vesselId) === String(V))!.status).not.toBe("available");
  });

  it("a CANCELLED Xola trip releases the boat", () => {
    const out = deriveVirtualAvailability({
      ...day,
      events: [ev("x4", { source: "xola", status: "cancelled", date: "2026-07-04", time: "13:30" })],
    });
    expect(out.find((s) => s.time === "13:30")!.status).toBe("available");
  });

  it("back-to-back departures still both sell", () => {
    // 13:30 and 15:30 on a 100-minute trip abut exactly (13:30–15:10, then 15:30). A closed
    // interval would refuse the operator's own schedule.
    const out = deriveVirtualAvailability(day);
    expect(out.filter((s) => s.status === "available")).toHaveLength(2);
  });
});

describe("deriveVirtualAvailability — a pending row occupies the hull (14.4, SPEC §2.8.3)", () => {
  // 13:30 and 15:15 on a 100-minute trip with 120 hold minutes. By trip time the 13:30 boat is
  // back at 15:10 and 15:15 sells; by hold minutes it is committed until 15:30 and 15:15 must not.
  const trip = (over: Partial<Offering> = {}) =>
    offering({
      tripLengthMinutes: 100,
      holdMinutes: 120,
      schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["13:30", "15:15"] },
      ...over,
    });
  const day = { ...base, offerings: [trip()], dateRange: ONE_SAT };
  const ASOF = "2026-07-04T12:00:00.000Z";
  const pending = (id: string, over: Partial<Reservation> = {}): Reservation => ({
    id: asId<"ReservationId">(id),
    eventId: null,
    source: "muster",
    customerName: "Hooper",
    partySize: 2,
    status: "pending",
    vesselId: V,
    date: "2026-07-04",
    time: "13:30",
    offeringId: asId<"OfferingId">("off-1"),
    reservedAt: "2026-07-04T11:55:00.000Z", // 5 min before asOf — live
    holdMinutes: 120,
    tripMinutes: 100,
    ...over,
  });
  const at = (out: ReturnType<typeof deriveVirtualAvailability>, time: string) => out.find((s) => s.time === time)!;

  it("a live pending row takes the hull for its OWN hold minutes — 15:15 is off the market (criterion 23)", () => {
    const out = deriveVirtualAvailability({ ...day, reservations: [pending("p0")], asOf: ASOF });
    expect(at(out, "13:30").status).not.toBe("available");
    expect(at(out, "15:15").status).not.toBe("available");
  });

  it("…and its own slot is `held`, not `booked` — nobody has paid", () => {
    // `held` since 14.9 (§2.8.10): somebody is at the checkout for THIS slot, and that clears
    // itself in one payment window. It read `unavailable` between 14.7 and 14.9, which was true
    // but blunt — it is the word for a hull busy with somebody ELSE's trip.
    const out = deriveVirtualAvailability({ ...day, reservations: [pending("p0")], asOf: ASOF });
    expect(at(out, "13:30").status).toBe("held");
    // The 15:15 departure the same row overlaps is `unavailable`, not `held` — the distinction is
    // WHERE the row is, and this is the assertion that pins the two apart.
    expect(at(out, "15:15").status).toBe("unavailable");
  });

  it("the row's FROZEN hold minutes govern, not the offering's current value (criterion 2)", () => {
    // The operator cut hold minutes to 60 after this row was written. Its boat is still
    // committed until 15:30.
    const out = deriveVirtualAvailability({
      ...day,
      offerings: [trip({ holdMinutes: 60 })],
      reservations: [pending("p0", { holdMinutes: 120 })],
      asOf: ASOF,
    });
    expect(at(out, "15:15").status).not.toBe("available");
  });

  it("a LAPSED pending row does not occupy — reservedAt older than the payment window", () => {
    const out = deriveVirtualAvailability({
      ...day,
      reservations: [pending("p1", { reservedAt: "2026-07-04T11:30:00.000Z" })], // 30 min ago
      asOf: ASOF,
    });
    expect(at(out, "13:30").status).toBe("available");
    expect(at(out, "15:15").status).toBe("available");
  });

  it("an admin-source pending row never lapses (DEC-163)", () => {
    const out = deriveVirtualAvailability({
      ...day,
      reservations: [pending("p2", { source: "admin", reservedAt: "2026-01-01T00:00:00.000Z" })],
      asOf: ASOF,
    });
    expect(at(out, "15:15").status).not.toBe("available");
  });

  it("no asOf ⇒ no pending row is live (same rule as holds)", () => {
    const out = deriveVirtualAvailability({ ...day, reservations: [pending("p3")] });
    expect(at(out, "13:30").status).toBe("available");
  });

  it("the ASKING slot is measured by hold minutes too — same rule both sides (§2.8.3)", () => {
    // A Xola trip at 15:20. Measured by its 100-minute trip the 13:30 departure is clear
    // (15:10); measured by its 120 hold minutes it is not (15:30).
    const out = deriveVirtualAvailability({
      ...day,
      events: [ev("x5", { source: "xola", date: "2026-07-04", time: "15:20" })],
    });
    expect(at(out, "13:30").status).not.toBe("available");
  });
});

describe("deriveVirtualAvailability — a paid trip holds its boat for its hold minutes (issue #1238)", () => {
  // One boat, one Saturday, a 100-minute trip with 120 hold minutes. Ann paid for 13:30, so her
  // trip record holds the boat until 15:30: 15:15 is inside its turnaround, 15:30 is not.
  const trip = offering({
    tripLengthMinutes: 100,
    holdMinutes: 120,
    schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["13:30", "15:15", "15:30"] },
  });
  const ANN = String(eventIdForSlot(V, "2026-07-04", "13:30"));
  /** The day after Ann's 13:30 is paid for, with her trip record shaped by `annsTrip`. */
  const dayAfterAnnPaid = (annsTrip: Partial<Event>) =>
    deriveVirtualAvailability({
      ...base,
      offerings: [trip],
      events: [ev(ANN, { date: "2026-07-04", time: "13:30", ...annsTrip })],
      reservations: [res("r-ann", ANN)],
    });
  const at = (out: ReturnType<typeof deriveVirtualAvailability>, time: string) => out.find((s) => s.time === time)!;

  it("AC2: 15:15 is not available after a paid 13:30 carrying 120 hold minutes; 15:30 is", () => {
    const out = dayAfterAnnPaid({ holdMinutes: 120, durationMinutes: 100 });
    expect(at(out, "15:15").status).toBe("unavailable");
    expect(at(out, "15:30").status).toBe("available");
  });

  it("AC6: a trip record with no hold minutes is measured by its trip time — 15:15 stays available", () => {
    const out = dayAfterAnnPaid({ durationMinutes: 100 });
    expect(at(out, "15:15").status).toBe("available");
  });
});

describe("deriveVirtualAvailability — price resolution (first match wins)", () => {
  const one = (over: Partial<Offering>) =>
    deriveVirtualAvailability({
      ...base,
      offerings: [offering(over)],
    })[0]!;

  it("weekday variation, flat cents", () => {
    expect(
      one({ priceVariations: [{ label: "Prime Sat", applies: { kind: "weekdays", weekdays: [5] }, adjustment: { kind: "flatCents", deltaCents: 10000 } }] }).priceCents,
    ).toBe(59900);
  });

  it("percent adjustment rounds to the cent", () => {
    expect(
      one({ priceVariations: [{ label: "Off-peak", applies: { kind: "weekdays", weekdays: [5] }, adjustment: { kind: "percent", percent: -20 } }] }).priceCents,
    ).toBe(39920); // 49900 × 0.8
  });

  it("earlier rule wins over a later one that also matches", () => {
    expect(
      one({
        priceVariations: [
          { label: "Holiday", applies: { kind: "date", date: "2026-07-04" }, adjustment: { kind: "flatCents", deltaCents: 10000 } },
          { label: "Any Sat", applies: { kind: "weekdays", weekdays: [5] }, adjustment: { kind: "flatCents", deltaCents: 50000 } },
        ],
      }).priceCents,
    ).toBe(59900); // first (Holiday) wins, not 99900
  });

  it("dateRange variation applies inside the span", () => {
    expect(
      one({ priceVariations: [{ label: "Peak week", applies: { kind: "dateRange", start: "2026-07-01", end: "2026-07-10" }, adjustment: { kind: "flatCents", deltaCents: 20000 } }] }).priceCents,
    ).toBe(69900);
  });

  it("no matching variation → the base fare", () => {
    expect(
      one({ priceVariations: [{ label: "Sundays", applies: { kind: "weekdays", weekdays: [6] }, adjustment: { kind: "flatCents", deltaCents: 10000 } }] }).priceCents,
    ).toBe(49900);
  });
});

describe("deriveVirtualAvailability — blocks subtract (DEC-125)", () => {
  it("vessel block (date range) darks its slots", () => {
    const out = deriveVirtualAvailability({
      ...base,
      dateRange: RANGE,
      blocks: [{ id: asId<"BlockId">("blk-v"), kind: "vessel", vesselId: V, startDate: "2026-07-04", endDate: "2026-07-04" }],
    });
    expect(out.find((s) => s.date === "2026-07-04")!.status).toBe("blocked");
    expect(out.find((s) => s.date === "2026-07-11")!.status).toBe("available");
  });

  it("location block darks slots in its time window, leaves others available", () => {
    const out = deriveVirtualAvailability({
      ...base,
      offerings: [offering({ schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["13:30", "17:00"] } })],
      blocks: [{ id: asId<"BlockId">("blk-l"), kind: "location", locationId: asId<"LocationId">("loc-dock"), date: "2026-07-04", startTime: "13:00", endTime: "14:00" }],
    });
    expect(out.find((s) => s.time === "13:30")!.status).toBe("blocked"); // in window
    expect(out.find((s) => s.time === "17:00")!.status).toBe("available"); // outside window
  });

  it("location block darks a departure whose TRIP runs into it, by the offering's trip length (issue #1089)", () => {
    const at = (tripLengthMinutes?: number) =>
      deriveVirtualAvailability({
        ...base,
        offerings: [
          offering({
            ...(tripLengthMinutes !== undefined ? { tripLengthMinutes } : {}),
            schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["13:30", "15:30"] },
          }),
        ],
        blocks: [{ id: asId<"BlockId">("blk-c"), kind: "location", locationId: asId<"LocationId">("loc-dock"), date: "2026-07-04", startTime: "15:31", endTime: "18:00" }],
      });
    // 15:30 is out until 17:10 — through the closure. 13:30 is back at 15:10.
    expect(at(100).find((s) => s.time === "15:30")!.status).toBe("blocked");
    expect(at(100).find((s) => s.time === "13:30")!.status).toBe("available");
    // A 150-minute trip from 13:30 is out until 16:00, so it is blocked too.
    expect(at(150).find((s) => s.time === "13:30")!.status).toBe("blocked");
    // No trip length set → the 100-minute fallback every other reader uses.
    expect(at(undefined).find((s) => s.time === "15:30")!.status).toBe("blocked");
    expect(at(undefined).find((s) => s.time === "13:30")!.status).toBe("available");
  });

  it("a location block at a DIFFERENT location doesn't touch this offering", () => {
    const out = deriveVirtualAvailability({
      ...base,
      blocks: [{ id: asId<"BlockId">("blk-l2"), kind: "location", locationId: asId<"LocationId">("loc-other"), date: "2026-07-04", startTime: "00:00", endTime: "23:59" }],
    });
    expect(out.find((s) => s.date === "2026-07-04")!.status).toBe("available");
  });

  it("vessel-hold darks exactly the held slot", () => {
    const out = deriveVirtualAvailability({
      ...base,
      dateRange: RANGE,
      blocks: [{ id: asId<"BlockId">("blk-h"), kind: "vesselHold", vesselId: V, date: "2026-07-04", time: "13:30" }],
    });
    expect(out.find((s) => s.date === "2026-07-04")!.status).toBe("blocked");
    expect(out.find((s) => s.date === "2026-07-11")!.status).toBe("available");
  });
});

describe("deriveVirtualAvailability — materialized events overlay (DEC-125 precedence)", () => {
  it("a per-departure override wins price + capacity and stays available", () => {
    const override = ev("evt-x", { time: "13:30", capacity: 8, price: 60000 });
    const slot = deriveVirtualAvailability({
      ...base,
      events: [override],
    })[0]!;
    expect(slot.status).toBe("available");
    expect(slot.capacity).toBe(8);
    expect(slot.priceCents).toBe(60000);
    expect(String(slot.eventId)).toBe("evt-x");
  });

  it("a booked slot is frozen 'booked'", () => {
    const booked = ev("evt-b", { time: "13:30" });
    const slot = deriveVirtualAvailability({
      ...base,
      events: [booked],
      reservations: [res("r1", "evt-b")], // active muster claim
    })[0]!;
    expect(slot.status).toBe("booked");
    expect(String(slot.eventId)).toBe("evt-b");
  });

  it("a cancelled reservation on the materialized event leaves the slot available", () => {
    const e = ev("evt-c", { time: "13:30" });
    const slot = deriveVirtualAvailability({
      ...base,
      events: [e],
      reservations: [res("r1", "evt-c", { status: "cancelled" })],
    })[0]!;
    expect(slot.status).toBe("available");
  });

  it("committed state beats a block — you can't block away a booking", () => {
    const booked = ev("evt-f", { time: "13:30" });
    const slot = deriveVirtualAvailability({
      ...base,
      events: [booked],
      reservations: [res("r1", "evt-f")],
      blocks: [{ id: asId<"BlockId">("blk-v"), kind: "vessel", vesselId: V, startDate: "2026-07-04", endDate: "2026-07-04" }],
    })[0]!;
    expect(slot.status).toBe("booked"); // not "blocked"
  });

  it("a Xola event occupies the hull but never becomes the Muster slot's event", () => {
    // Two halves, and #615 inverted one of them. A Xola event must never overlay a Muster
    // slot's IDENTITY — its money lives in Xola (DEC-105) and it must not be sold or mutated
    // through the Muster funnel, so `eventId` stays undefined. But it does occupy the boat,
    // and this test used to assert the slot stayed `available` — encoding the double-sell as
    // the contract. It was green the whole time.
    const xola = ev("evt-xola", { time: "13:30", source: "xola" });
    const slot = deriveVirtualAvailability({
      ...base,
      events: [xola],
    })[0]!;
    expect(slot.eventId).toBeUndefined(); // still purely virtual — not Muster's to sell
    expect(slot.status).toBe("unavailable"); // …but the hull is taken
  });
});

/**
 * Precedence against a live pending row (14.7).
 *
 * These three cases came from the `checkout_holds` block that stood here until 14.7. The table is
 * gone and the customer-at-Stripe it stood for is a `pending` reservation, so the questions are
 * re-asked of the thing that answers them now — a `held` status no longer exists, and a pending
 * row reaches `unavailable` through the hull check.
 */
describe("deriveVirtualAvailability — what outranks a live pending row", () => {
  const ASOF = "2026-07-04T12:10:00.000Z";
  const pend = (over: Partial<Reservation> = {}): Reservation => ({
    id: asId<"ReservationId">("p-rank"),
    eventId: null,
    source: "muster",
    customerName: "Hooper",
    partySize: 4,
    status: "pending",
    vesselId: V,
    date: "2026-07-04",
    time: "13:30",
    offeringId: asId<"OfferingId">("off-1"),
    reservedAt: "2026-07-04T12:05:00.000Z", // 5 min before asOf — live
    holdMinutes: 120,
    tripMinutes: 100,
    ...over,
  });

  it("a booked Event outranks a live pending row on the same slot", () => {
    // Both are true of the slot; only one is what an operator needs to see. `booked` carries a
    // customer's name onto the calendar, `unavailable` does not.
    const out = deriveVirtualAvailability({
      ...base,
      events: [ev("evt-b", { time: "13:30" })],
      reservations: [res("r1", "evt-b"), pend()],
      asOf: ASOF,
    });
    expect(out[0]!.status).toBe("booked");
  });

  it("a block outranks a live pending row on the same slot", () => {
    // A block is a deliberate operator act and the calendar has to show it as one — being
    // unsellable twice over is still blocked.
    const out = deriveVirtualAvailability({
      ...base,
      blocks: [{ id: asId<"BlockId">("blk"), kind: "vesselHold", vesselId: V, date: "2026-07-04", time: "13:30" }],
      reservations: [pend()],
      asOf: ASOF,
    });
    expect(out[0]!.status).toBe("blocked");
  });

  it("a pending row on a DIFFERENT day doesn't touch this one", () => {
    const out = deriveVirtualAvailability({
      ...base,
      dateRange: RANGE,
      reservations: [pend({ date: "2026-07-11" })],
      asOf: ASOF,
    });
    expect(out.find((s) => s.date === "2026-07-04")!.status).toBe("available");
    // Its own slot on its own day — `held` since 14.9, not `unavailable`.
    expect(out.find((s) => s.date === "2026-07-11")!.status).toBe("held");
  });
});

describe("isSlotBlocked — shared block predicate", () => {
  const L = "loc-dock";
  const TRIP = 100;
  it("vesselHold matches exact slot only", () => {
    const blocks: Block[] = [{ id: asId<"BlockId">("b"), kind: "vesselHold", vesselId: V, date: "2026-07-04", time: "13:30" }];
    expect(isSlotBlocked(blocks, L, V, "2026-07-04", "13:30", TRIP)).toBe(true);
    expect(isSlotBlocked(blocks, L, V, "2026-07-04", "17:00", TRIP)).toBe(false);
  });
  it("vessel block covers its inclusive date range", () => {
    const blocks: Block[] = [{ id: asId<"BlockId">("b"), kind: "vessel", vesselId: V, startDate: "2026-07-04", endDate: "2026-07-06" }];
    expect(isSlotBlocked(blocks, L, V, "2026-07-05", "13:30", TRIP)).toBe(true);
    expect(isSlotBlocked(blocks, L, V, "2026-07-07", "13:30", TRIP)).toBe(false);
  });
  it("location block covers its time window at its location", () => {
    const blocks: Block[] = [{ id: asId<"BlockId">("b"), kind: "location", locationId: asId<"LocationId">("loc-dock"), date: "2026-07-04", startTime: "13:00", endTime: "14:00" }];
    expect(isSlotBlocked(blocks, "loc-dock", V, "2026-07-04", "13:30", TRIP)).toBe(true);
    expect(isSlotBlocked(blocks, "loc-dock", V, "2026-07-04", "15:00", TRIP)).toBe(false);
    expect(isSlotBlocked(blocks, "loc-other", V, "2026-07-04", "13:30", TRIP)).toBe(false);
  });

  // ── Issue #1089: a closure covers every trip that would be ON THE WATER during it ──────
  // It used to test the departure's START only, so a closure beginning a minute after a boat
  // left kept that trip for sale — a boat sold into a closed river.
  const closure: Block[] = [{ id: asId<"BlockId">("c"), kind: "location", locationId: asId<"LocationId">("loc-dock"), date: "2026-07-04", startTime: "15:31", endTime: "18:00" }];

  it("blocks a departure that starts BEFORE the closure but is still out when it begins (operator's case)", () => {
    // 15:30 + 100 = 17:10, straight through a 15:31 closure.
    expect(isSlotBlocked(closure, L, V, "2026-07-04", "15:30", TRIP)).toBe(true);
  });

  it("measures by TRIP length — a trip back before the closure is not blocked", () => {
    // 13:45 + 100 = 15:25, back six minutes before the river closes (operator, 2026-09-25: trip,
    // not hold — turnaround at the dock doesn't need the river).
    expect(isSlotBlocked(closure, L, V, "2026-07-04", "13:45", TRIP)).toBe(false);
  });

  it("half-open at both edges: back exactly at the start, or leaving exactly at the end, is clear", () => {
    expect(isSlotBlocked(closure, L, V, "2026-07-04", "13:51", TRIP)).toBe(false); // back 15:31
    expect(isSlotBlocked(closure, L, V, "2026-07-04", "18:00", TRIP)).toBe(false); // leaves 18:00
    expect(isSlotBlocked(closure, L, V, "2026-07-04", "17:59", TRIP)).toBe(true);
  });

  it("fails closed: a window or time that won't parse blocks the slot rather than selling it", () => {
    const bad: Block[] = [{ id: asId<"BlockId">("bad"), kind: "location", locationId: asId<"LocationId">("loc-dock"), date: "2026-07-04", startTime: "3pm", endTime: "18:00" }];
    expect(isSlotBlocked(bad, L, V, "2026-07-04", "09:00", TRIP)).toBe(true);
    expect(isSlotBlocked(closure, L, V, "2026-07-04", "9ish", TRIP)).toBe(true);
    expect(isSlotBlocked(closure, L, V, "2026-07-04", "09:00", Number.NaN)).toBe(true);
    // …only at its own location and date — bad data there doesn't leak to other docks or days.
    expect(isSlotBlocked(bad, "loc-other", V, "2026-07-04", "09:00", TRIP)).toBe(false);
    expect(isSlotBlocked(bad, L, V, "2026-07-05", "09:00", TRIP)).toBe(false);
  });

  it("a longer trip reaches further back", () => {
    expect(isSlotBlocked(closure, L, V, "2026-07-04", "13:30", 150)).toBe(true); // back 16:00
    expect(isSlotBlocked(closure, L, V, "2026-07-04", "13:30", 100)).toBe(false); // back 15:10
  });
});

describe("slot-identity helpers — the 12.1 guardrail contract", () => {
  it("slotIdentity is vessel|date|time", () => {
    expect(slotIdentity(V, "2026-07-04", "13:30")).toBe("vessel-brew-2|2026-07-04|13:30");
  });

  it("eventIdForSlot is deterministic and slot-derived", () => {
    expect(String(eventIdForSlot(V, "2026-07-04", "13:30"))).toBe("slot_vessel-brew-2|2026-07-04|13:30");
    expect(eventIdForSlot(V, "2026-07-04", "13:30")).toBe(eventIdForSlot(V, "2026-07-04", "13:30"));
  });
});

/**
 * A departed trip is `departed`, on the calendar as well as at the write (issue #824,
 * criterion 5: *"The calendar and the write refuse the same set of departures."*).
 *
 * Before this the write had no clock check at all and the only read-side guard was
 * `sp.date >= today` on `/book` — day granularity, so this morning's 10am departure went on
 * being advertised all afternoon.
 *
 * **`departed` is its own status and not `unavailable`, deliberately.** The admin calendar counts
 * `unavailable` as booked (`calendar-view.tsx:397`, `:619`, `:720`), so reusing it would put a
 * phantom sold card on every past departure — the exact defect #615/#691 fixed. A past empty slot
 * is neither sold, nor open, nor blocked, and the counters should say so by counting it nowhere.
 *
 * Times are a vessel-local wall clock. In America/New_York in July (UTC-4), 13:30 local is
 * 17:30 UTC — every `asOf` below is chosen against that.
 */
describe("deriveVirtualAvailability — a departed trip (issue #824)", () => {
  const BEFORE = "2026-07-04T12:00:00.000Z"; // 08:00 local, 5.5 h before the 13:30 departure
  const AFTER = "2026-07-04T18:00:00.000Z"; //  14:00 local, half an hour after it

  it("is `departed` once its instant has passed", () => {
    const out = deriveVirtualAvailability({ ...base, asOf: AFTER });
    expect(out[0]!.status).toBe("departed");
  });

  it("is still `available` before it leaves", () => {
    expect(deriveVirtualAvailability({ ...base, asOf: BEFORE })[0]!.status).toBe("available");
  });

  it("is NOT `unavailable` — that would count as booked on the operator's calendar", () => {
    // The assertion that stops a well-meaning simplification: collapsing `departed` into
    // `unavailable` puts a phantom sold card on every past departure.
    expect(deriveVirtualAvailability({ ...base, asOf: AFTER })[0]!.status).not.toBe("unavailable");
  });

  it("a BOOKED past trip still reads `booked` — it is history, and it was sold", () => {
    // Precedence: a sale outranks having sailed. The operator's calendar has to keep drawing the
    // customer's name on a trip that already ran.
    const out = deriveVirtualAvailability({
      ...base,
      events: [ev("evt-past", { time: "13:30" })],
      reservations: [res("r1", "evt-past")],
      asOf: AFTER,
    });
    expect(out[0]!.status).toBe("booked");
  });

  it("no asOf ⇒ nothing is departed, the same conservative rule pending rows get", () => {
    // The deriver has one clock input. Without it, it cannot know, and guessing would hide slots.
    expect(deriveVirtualAvailability({ ...base })[0]!.status).toBe("available");
  });
});

/**
 * A live pending row shows on the calendar as `held` (SPEC §2.8.10 `:1925`, and the §2.10.2
 * slot-state table at `:2398`: *"Someone is at the checkout for this slot."*).
 *
 * 14.7 retired `held` along with `checkout_holds` — it meant a hold row, nothing produced it and
 * nothing read it. It comes back here driven by the pending row, because `unavailable` conflates
 * two facts an operator needs apart: *"a customer is mid-checkout, this clears in fifteen
 * minutes"* and *"the boat is out on another trip."* That is the same conflation the
 * `booked`/`unavailable` split already fixed once (#615, #691).
 *
 * The distinction is WHERE the row is: a pending row at THIS slot is `held`; a pending row
 * elsewhere on the hull whose window overlaps this departure is `unavailable`, exactly as any
 * other trip would be.
 */
describe("deriveVirtualAvailability — a live pending row is `held` (§2.8.10)", () => {
  const ASOF = "2026-07-04T12:00:00.000Z";
  const pend = (over: Partial<Reservation> = {}): Reservation => ({
    id: asId<"ReservationId">("p-held"),
    eventId: null,
    source: "muster",
    customerName: "Hooper",
    partySize: 4,
    status: "pending",
    vesselId: V,
    date: "2026-07-04",
    time: "13:30",
    offeringId: asId<"OfferingId">("off-1"),
    reservedAt: "2026-07-04T11:55:00.000Z", // 5 min before ASOF — live
    holdMinutes: 120,
    tripMinutes: 100,
    ...over,
  });

  it("marks the slot the customer is checking out for as `held`", () => {
    const out = deriveVirtualAvailability({ ...base, reservations: [pend()], asOf: ASOF });
    expect(out[0]!.status).toBe("held");
  });

  it("a LAPSED row leaves the slot available — held is a live state, not a stored one", () => {
    const out = deriveVirtualAvailability({
      ...base,
      reservations: [pend({ reservedAt: "2026-07-04T11:30:00.000Z" })], // 30 min ago
      asOf: ASOF,
    });
    expect(out[0]!.status).toBe("available");
  });

  it("no asOf ⇒ not held, the same conservative rule the occupancy math gets", () => {
    expect(deriveVirtualAvailability({ ...base, reservations: [pend()] })[0]!.status).toBe(
      "available",
    );
  });

  it("a booking outranks a held slot", () => {
    const out = deriveVirtualAvailability({
      ...base,
      events: [ev("evt-b", { time: "13:30" })],
      reservations: [res("r1", "evt-b"), pend()],
      asOf: ASOF,
    });
    expect(out[0]!.status).toBe("booked");
  });

  it("a block outranks a held slot", () => {
    const out = deriveVirtualAvailability({
      ...base,
      blocks: [{ id: asId<"BlockId">("blk"), kind: "vesselHold", vesselId: V, date: "2026-07-04", time: "13:30" }],
      reservations: [pend()],
      asOf: ASOF,
    });
    expect(out[0]!.status).toBe("blocked");
  });
});

/**
 * `departed` describes an EMPTY slot that has passed — never a slot something happened on.
 *
 * The first cut ranked it above `occupied`, and `/security-review` caught what that did: a XOLA
 * charter earlier today takes the virtual branch (Xola events are never in `eventBySlot`, which is
 * muster-only), so it drew as an inert grey "Departed" card instead of the customer's name and a
 * link. This morning's charters vanished from the operator's grid.
 *
 * §2.10.2's own words are "nobody bought it and nobody now can" — the state is about an unsold
 * slot. A trip that ran is still a trip that ran.
 */
describe("deriveVirtualAvailability — departed never swallows a real trip", () => {
  const AFTER = "2026-07-04T18:00:00.000Z"; // 14:00 local, after the 13:30 departure

  it("a XOLA charter earlier today still reads `unavailable`, not `departed`", () => {
    const out = deriveVirtualAvailability({
      ...base,
      events: [ev("x-past", { source: "xola", time: "13:30" })],
      asOf: AFTER,
    });
    expect(out[0]!.status).toBe("unavailable");
  });

  it("a BOOKED past trip still reads `booked`", () => {
    const out = deriveVirtualAvailability({
      ...base,
      events: [ev("evt-past", { time: "13:30" })],
      reservations: [res("r1", "evt-past")],
      asOf: AFTER,
    });
    expect(out[0]!.status).toBe("booked");
  });

  it("a blocked past slot still reads `blocked` — the operator's act outlives the departure", () => {
    const out = deriveVirtualAvailability({
      ...base,
      blocks: [{ id: asId<"BlockId">("blk"), kind: "vesselHold", vesselId: V, date: "2026-07-04", time: "13:30" }],
      asOf: AFTER,
    });
    expect(out[0]!.status).toBe("blocked");
  });

  it("…and an EMPTY past slot is `departed` — the case the state is actually for", () => {
    expect(deriveVirtualAvailability({ ...base, asOf: AFTER })[0]!.status).toBe("departed");
  });
});

/**
 * The booking cutoff (DEC-193, `docs/SPEC.md §2.8.4`): a length of time before a departure inside
 * which the public site stops selling it. Measured the way `departed` is — on the instant, with the
 * same `<=` boundary — so it is `hasDeparted` asked about a later clock, not a second rule.
 *
 * 13:30 local in July is 17:30 UTC, so a 4-hour cutoff starts at 13:30 UTC.
 */
describe("insideBookingCutoff — the booking cutoff (DEC-193)", () => {
  it("is inside at exactly `hours` before the departure — the same `<=` as departed", () => {
    expect(insideBookingCutoff("2026-07-04", "13:30", "2026-07-04T13:30:00.000Z", 4)).toBe(true);
  });

  it("is outside a millisecond earlier", () => {
    expect(insideBookingCutoff("2026-07-04", "13:30", "2026-07-04T13:29:59.999Z", 4)).toBe(false);
  });

  it("0 hours cuts nothing off — not even a departed trip, which is `departed`'s job", () => {
    expect(insideBookingCutoff("2026-07-04", "13:30", "2026-07-04T18:00:00.000Z", 0)).toBe(false);
  });
});

/**
 * Insurance is sold only while it can still be used (16.8): it buys a refund for cancelling 72
 * hours or more out, so inside 72 hours it buys nothing. The 13:30 departure on 2026-07-04 is
 * 17:30Z; 72 hours before it is 2026-07-01T17:30Z.
 */
describe("insuranceOnSale — not inside the 72 hours it buys", () => {
  it("is on sale at exactly 72 hours out — the refund's own inclusive line", () => {
    expect(insuranceOnSale("2026-07-04", "13:30", "2026-07-01T17:30:00.000Z")).toBe(true);
  });

  it("is off sale a millisecond later", () => {
    expect(insuranceOnSale("2026-07-04", "13:30", "2026-07-01T17:30:00.001Z")).toBe(false);
  });

  it("is on sale well before, and off sale on the day", () => {
    expect(insuranceOnSale("2026-07-04", "13:30", "2026-06-20T12:00:00.000Z")).toBe(true);
    expect(insuranceOnSale("2026-07-04", "13:30", "2026-07-04T12:00:00.000Z")).toBe(false);
  });
});

/**
 * Inside the cutoff a slot stays `available` and carries `phoneOnly: true` (issue #1071). A flag
 * rather than a new status, so every operator reader that tests `status === "available"` keeps
 * counting it open and can still book it; only the customer's readers learn the flag.
 */
describe("deriveVirtualAvailability — the booking cutoff flags a slot phone-only (DEC-193)", () => {
  const INSIDE = "2026-07-04T14:00:00.000Z"; // 10:00 local, 3.5 h before the 13:30 departure
  const OUTSIDE = "2026-07-04T12:00:00.000Z"; // 08:00 local, 5.5 h before it
  const AFTER = "2026-07-04T18:00:00.000Z"; // 14:00 local, after it

  it("an open slot inside the cutoff is still `available`, flagged phone-only", () => {
    const [s] = deriveVirtualAvailability({ ...base, asOf: INSIDE, bookingCutoffHours: 4 });
    expect(s!.status).toBe("available");
    expect(s!.phoneOnly).toBe(true);
  });

  it("outside the cutoff, no flag", () => {
    const [s] = deriveVirtualAvailability({ ...base, asOf: OUTSIDE, bookingCutoffHours: 4 });
    expect(s!.status).toBe("available");
    expect(s!.phoneOnly).toBeUndefined();
  });

  it("no cutoff given ⇒ no flag — the fallback is no cutoff", () => {
    expect(deriveVirtualAvailability({ ...base, asOf: INSIDE })[0]!.phoneOnly).toBeUndefined();
  });

  it("no asOf ⇒ no flag, the same conservative rule `departed` gets", () => {
    expect(deriveVirtualAvailability({ ...base, bookingCutoffHours: 4 })[0]!.phoneOnly).toBeUndefined();
  });

  it("a departed slot reads `departed`, never phone-only", () => {
    const [s] = deriveVirtualAvailability({ ...base, asOf: AFTER, bookingCutoffHours: 4 });
    expect(s!.status).toBe("departed");
    expect(s!.phoneOnly).toBeUndefined();
  });

  it("a booked slot is never flagged", () => {
    const [s] = deriveVirtualAvailability({
      ...base,
      events: [ev("evt-b", { time: "13:30" })],
      reservations: [res("r1", "evt-b")],
      asOf: INSIDE,
      bookingCutoffHours: 4,
    });
    expect(s!.status).toBe("booked");
    expect(s!.phoneOnly).toBeUndefined();
  });

  it("a blocked slot is never flagged", () => {
    const [s] = deriveVirtualAvailability({
      ...base,
      blocks: [{ id: asId<"BlockId">("blk"), kind: "vesselHold", vesselId: V, date: "2026-07-04", time: "13:30" }],
      asOf: INSIDE,
      bookingCutoffHours: 4,
    });
    expect(s!.status).toBe("blocked");
    expect(s!.phoneOnly).toBeUndefined();
  });

  it("a held slot is never flagged", () => {
    const [s] = deriveVirtualAvailability({
      ...base,
      reservations: [
        {
          id: asId<"ReservationId">("p-held"),
          eventId: null,
          source: "muster",
          customerName: "Hooper",
          partySize: 4,
          status: "pending",
          vesselId: V,
          date: "2026-07-04",
          time: "13:30",
          offeringId: asId<"OfferingId">("off-1"),
          reservedAt: "2026-07-04T13:55:00.000Z", // 5 min before INSIDE — live
          holdMinutes: 120,
          tripMinutes: 100,
        },
      ],
      asOf: INSIDE,
      bookingCutoffHours: 4,
    });
    expect(s!.status).toBe("held");
    expect(s!.phoneOnly).toBeUndefined();
  });

  it("a busy hull is never flagged", () => {
    const [s] = deriveVirtualAvailability({
      ...base,
      events: [ev("x-1", { source: "xola", time: "13:30" })],
      asOf: INSIDE,
      bookingCutoffHours: 4,
    });
    expect(s!.status).toBe("unavailable");
    expect(s!.phoneOnly).toBeUndefined();
  });

  it("an unbooked override Event inside the cutoff is flagged like a virtual slot", () => {
    const [s] = deriveVirtualAvailability({
      ...base,
      events: [ev("evt-override", { time: "13:30", price: 59900 })],
      asOf: INSIDE,
      bookingCutoffHours: 4,
    });
    expect(s!.status).toBe("available");
    expect(s!.phoneOnly).toBe(true);
  });
});
