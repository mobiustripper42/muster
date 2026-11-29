/**
 * Starting a checkout or a phone booking after a PAID trip (issue #1238): the trip record holds
 * its boat for its hold minutes, not its trip time. One boat, one day, a 100-minute trip with 120
 * hold minutes, and Ann has paid for 13:30 — her trip holds the boat until 15:30.
 */
import { describe, expect, it } from "vitest";
import { InMemoryRepository } from "../adapters/in-memory-repository.js";
import type { Offering, Reservation } from "../domain/entities.js";
import { asId, type VesselId } from "../domain/ids.js";
import { eventIdForSlot } from "./availability.js";
import { claimDepartureSlot, CUSTOMER_RULES, OPERATOR_RULES, type ClaimRules } from "./claim.js";

const BOAT = asId<"VesselId">("v-one");
const OFF = asId<"OfferingId">("off-1");
const DATE = "2026-07-04"; // a Saturday
const NOW = () => "2026-07-01T12:00:00.000Z";
const ANN = asId<"ReservationId">("resv-ann");

const offering: Offering = {
  id: OFF,
  tenantId: asId<"TenantId">("t"),
  name: "Cruise",
  status: "live",
  vesselIds: [BOAT],
  locationId: asId<"LocationId">("loc-1"),
  schedule: {
    seasonStart: "2026-06-01",
    seasonEnd: "2026-08-31",
    weekdays: [5],
    departureTimes: ["13:30", "15:15", "15:30"],
  },
  basePriceCents: 49900,
  priceVariations: [],
  extraGuestPriceCents: 5000,
  tripLengthMinutes: 100,
  holdMinutes: 120,
};

/** The world: the offering, its one boat, and Ann's paid 13:30 — its trip record and booking. */
async function afterAnnPaid(): Promise<InMemoryRepository> {
  const repo = new InMemoryRepository();
  await repo.saveOffering(offering);
  await repo.saveVessel({ id: BOAT, name: "One", coiMaxPax: 12, manning: [] });
  const annsTrip = eventIdForSlot(BOAT, DATE, "13:30");
  await repo.saveEvent({
    id: annsTrip,
    vesselId: BOAT,
    date: DATE,
    time: "13:30",
    capacity: 12,
    status: "scheduled",
    source: "muster",
    durationMinutes: 100,
    holdMinutes: 120,
  });
  await repo.saveReservation({
    id: ANN,
    eventId: annsTrip,
    source: "muster",
    status: "booked",
    customerName: "Ann",
    partySize: 4,
    vesselId: BOAT,
    date: DATE,
    time: "13:30",
    offeringId: OFF,
    holdMinutes: 120,
    tripMinutes: 100,
  });
  return repo;
}

let seq = 0;
/** The caller's pending row, as checkout or the operator's phone booking builds it. */
const builder =
  (time: string, source: "muster" | "admin") =>
  (vesselId: VesselId, prior: Reservation | null, at: string): Reservation => ({
    id: prior?.id ?? asId<"ReservationId">(`resv-new-${++seq}`),
    eventId: null,
    source,
    status: "pending",
    customerName: "Ben",
    partySize: 4,
    vesselId,
    date: DATE,
    time,
    offeringId: OFF,
    ...(source === "muster" ? { reservedAt: at } : {}),
    holdMinutes: 120,
    tripMinutes: 100,
    updatedAt: at,
  });

function claimAt(repo: InMemoryRepository, time: string, rules: ClaimRules = CUSTOMER_RULES) {
  const req = { offeringId: OFF, date: DATE, time, guestCount: 4, vesselId: BOAT };
  return claimDepartureSlot(repo, req, builder(time, rules.actor === "admin" ? "admin" : "muster"), NOW, rules);
}

/** Every stored reservation that is not Ann's — what a refused claim must leave empty. */
async function othersThanAnn(repo: InMemoryRepository): Promise<Reservation[]> {
  return (await repo.listAllReservations()).filter((r) => String(r.id) !== String(ANN));
}

describe("claimDepartureSlot — a paid trip holds its boat for its hold minutes (issue #1238)", () => {
  it("AC3: a checkout for 15:15 after Ann's paid 13:30 is sold out, and nothing is stored", async () => {
    const repo = await afterAnnPaid();
    expect(await claimAt(repo, "15:15")).toEqual({ soldOut: true });
    expect(await othersThanAnn(repo)).toEqual([]);
  });

  it("AC3: a phone booking for 15:15 after Ann's paid 13:30 is refused the same way", async () => {
    const repo = await afterAnnPaid();
    expect(await claimAt(repo, "15:15", OPERATOR_RULES)).toEqual({ soldOut: true });
    expect(await othersThanAnn(repo)).toEqual([]);
  });

  it("AC3: a checkout for 15:30, where Ann's hold minutes end, goes through", async () => {
    const repo = await afterAnnPaid();
    const res = await claimAt(repo, "15:30");
    expect(res).toMatchObject({ reused: false, claimed: { vesselId: BOAT, time: "15:30", status: "pending" } });
  });
});
