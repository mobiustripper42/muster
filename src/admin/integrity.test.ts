import { describe, expect, it } from "vitest";
import { InMemoryRepository } from "../adapters/in-memory-repository.js";
import { asId } from "../domain/ids.js";
import type {
  Ask,
  Credential,
  CrewMember,
  Event,
  PtoWindow,
  Reservation,
  RoleType,
  Seat,
  Shift,
  Vessel,
} from "../domain/entities.js";
import { checkIntegrity } from "./integrity.js";

const TENANT = asId<"TenantId">("t");
const ROLE = asId<"RoleTypeId">("role-captain");
const VESSEL = asId<"VesselId">("vessel-1");
const CREW = asId<"CrewMemberId">("crew-a");
const EVENT = asId<"EventId">("evt-1");
const SHIFT = asId<"ShiftId">("shift-1");
const SEAT = asId<"SeatId">("seat-1");
const NOW = "2026-07-01T12:00:00.000Z";

/** A repo wired with one valid, fully-connected spine. */
async function seedSpine(): Promise<InMemoryRepository> {
  const repo = new InMemoryRepository();
  const role: RoleType = { id: ROLE, tenantId: TENANT, name: "captain" };
  const vessel: Vessel = {
    id: VESSEL,
    name: "Hops",
    coiMaxPax: 12,
    manning: [{ roleTypeId: ROLE, count: 2 }],
  };
  const crew: CrewMember = {
    id: CREW,
    name: "Quint",
    phone: "555",
    ratings: [ROLE],
    status: "active",
    reliabilityScore: null,
  };
  const event: Event = {
    id: EVENT,
    vesselId: VESSEL,
    date: "2026-07-01",
    time: "14:00",
    capacity: 12,
    source: "xola", status: "scheduled",
  };
  const reservation: Reservation = {
    id: asId<"ReservationId">("resv-1"),
    eventId: EVENT,
    source: "xola",
    customerName: "Brody",
    partySize: 4,
    status: "booked",
  };
  const shift: Shift = {
    id: SHIFT,
    vesselId: VESSEL,
    date: "2026-07-01",
    state: "Pending",
    eventIds: [EVENT],
  };
  const seat: Seat = {
    id: SEAT,
    shiftId: SHIFT,
    role: ROLE,
    kind: "required",
    state: "Confirmed",
    assignedCrewMemberId: CREW,
  };
  const ask: Ask = {
    id: asId<"AskId">("ask-1"),
    seatId: SEAT,
    crewMemberId: CREW,
    channel: "push",
    sentAt: "2026-07-01T12:00:00.000Z",
  };
  const credential: Credential = {
    id: asId<"CredentialId">("cred-1"),
    crewMemberId: CREW,
    type: "MMC",
    expiry: "2026-12-31",
  };
  const pto: PtoWindow = {
    id: asId<"PtoWindowId">("pto-1"),
    crewMemberId: CREW,
    start: "2026-08-01",
    end: "2026-08-05",
  };
  await repo.saveRoleType(role);
  await repo.saveVessel(vessel);
  await repo.saveCrewMember(crew);
  await repo.saveEvent(event);
  await repo.saveReservation(reservation);
  await repo.saveShift(shift);
  await repo.saveSeat(seat);
  await repo.saveAsk(ask);
  await repo.saveCredential(credential);
  await repo.savePtoWindow(pto);
  return repo;
}

describe("checkIntegrity", () => {
  it("a fully-connected spine has no violations", async () => {
    const repo = await seedSpine();
    const report = await checkIntegrity(repo);
    expect(report.ok).toBe(true);
    expect(report.violations).toEqual([]);
    expect(report.scanned.seats).toBe(1);
  });

  it("a pending row with no event is intact — that null is the contract, not a dangling ref (14.3, §2.8.2)", async () => {
    const repo = await seedSpine();
    await repo.saveReservation({
      id: asId<"ReservationId">("resv-pending"),
      eventId: null,
      source: "muster",
      customerName: "Mid Checkout",
      partySize: 2,
      status: "pending",
    });
    const report = await checkIntegrity(repo);
    expect(report.ok).toBe(true);
    expect(report.violations).toEqual([]);
  });

  it("a BOOKED row with no event is a violation — confirm sets eventId, so a null there is a write bug", async () => {
    const repo = await seedSpine();
    await repo.saveReservation({
      id: asId<"ReservationId">("resv-bad"),
      eventId: null,
      source: "muster",
      customerName: "Half Confirmed",
      partySize: 2,
      status: "booked",
    });
    const report = await checkIntegrity(repo);
    expect(report.ok).toBe(false);
    expect(report.violations).toContainEqual({
      entity: "reservation",
      id: "resv-bad",
      ref: "eventId",
      missingId: "(null on a booked row)",
    });
  });

  it("AC1: cancelling a phone booking nobody paid for leaves the report green", async () => {
    const repo = await seedSpine();
    const id = asId<"ReservationId">("resv-phone");
    await repo.saveReservation({
      id,
      eventId: null,
      source: "admin",
      customerName: "Phone Caller",
      partySize: 2,
      status: "pending",
    });
    expect(await repo.cancelPendingIfUnpaid(id, "operator", NOW)).toBe(true);
    const report = await checkIntegrity(repo);
    expect(report.violations).toEqual([]);
  });

  it("AC2: a cancelled web booking that has lost its trip is still a violation", async () => {
    const repo = await seedSpine();
    await repo.saveReservation({
      id: asId<"ReservationId">("resv-lost-trip"),
      eventId: null,
      source: "muster",
      customerName: "Paid Then Cancelled",
      partySize: 2,
      status: "cancelled",
    });
    const report = await checkIntegrity(repo);
    expect(report.violations.map(({ entity, id, ref }) => ({ entity, id, ref }))).toEqual([
      { entity: "reservation", id: "resv-lost-trip", ref: "eventId" },
    ]);
  });

  it("an empty store is trivially intact", async () => {
    const report = await checkIntegrity(new InMemoryRepository());
    expect(report.ok).toBe(true);
  });

  it("catches an orphan seat whose shift is gone (no FK would have)", async () => {
    const repo = await seedSpine();
    await repo.saveSeat({
      id: asId<"SeatId">("seat-orphan"),
      shiftId: asId<"ShiftId">("shift-ghost"),
      role: ROLE,
      kind: "required",
      state: "Open",
    });
    const report = await checkIntegrity(repo);
    expect(report.ok).toBe(false);
    expect(report.violations).toContainEqual({
      entity: "seat",
      id: "seat-orphan",
      ref: "shiftId",
      missingId: "shift-ghost",
    });
  });

  it("catches a dangling crew assignment and credential", async () => {
    const repo = await seedSpine();
    const ghostCrew = asId<"CrewMemberId">("crew-ghost");
    await repo.saveSeat({
      id: SEAT,
      shiftId: SHIFT,
      role: ROLE,
      kind: "required",
      state: "Confirmed",
      assignedCrewMemberId: ghostCrew,
    });
    await repo.saveCredential({
      id: asId<"CredentialId">("cred-ghost"),
      crewMemberId: ghostCrew,
      type: "MMC",
      expiry: "2026-12-31",
    });
    const report = await checkIntegrity(repo);
    const refs = report.violations.map((v) => `${v.entity}.${v.ref}`);
    expect(refs).toContain("seat.assignedCrewMemberId");
    expect(refs).toContain("credential.crewMemberId");
  });

  it("catches the refs that arrived after this diagnostic was written (#584)", async () => {
    // The crew audit log (DEC-118) and vessel→location. (The notice and ring outbox checks went
    // with their tables in issue #935.) Each is a table that landed after the
    // diagnostic and inherited no check, because nothing made adding one part of adding a
    // table — see integrity-coverage.ts.
    const repo = await seedSpine();
    const ghostCrew = asId<"CrewMemberId">("crew-ghost");

    await repo.appendAuditEvent({
      id: asId<"AuditEventId">("audit-1"),
      crewMemberId: ghostCrew,
      actorKind: "engine",
      type: "crew_added",
      timestamp: NOW,
      metadata: {},
    });

    const report = await checkIntegrity(repo);
    expect(report.ok).toBe(false);
    const refs = report.violations.map((v) => `${v.entity}.${v.ref}`).sort();
    expect(refs).toEqual(["auditEvent.crewMemberId"]);
  });

  it("catches a time punch whose auto-matched shift is gone, and tolerates an untagged one (#625)", async () => {
    // `time_punches.shift_id` is deliberately un-FK'd (SPEC §2.9.2): the tag is an
    // annotation, and reforming a shift must never take a punch with it. Un-FK'd is
    // exactly why the diagnostic has to walk it. A NULL tag is the normal
    // zero-or-many-matches case and must never be reported.
    const repo = await seedSpine();
    await repo.saveTimePunch({
      id: asId<"TimePunchId">("punch-untagged"),
      crewMemberId: CREW,
      inAt: NOW,
      outAt: null,
      shiftId: null,
      origin: "crew",
      adminEditedAt: null,
    });
    expect((await checkIntegrity(repo)).ok).toBe(true);

    await repo.saveTimePunch({
      id: asId<"TimePunchId">("punch-ghost"),
      crewMemberId: CREW,
      inAt: NOW,
      outAt: "2026-07-01T20:00:00.000Z",
      shiftId: asId<"ShiftId">("shift-ghost"),
      origin: "crew",
      adminEditedAt: null,
    });

    const report = await checkIntegrity(repo);
    expect(report.ok).toBe(false);
    expect(report.violations.map((v) => `${v.entity}.${v.ref}`)).toEqual([
      "timePunch.shiftId",
    ]);
    expect(report.scanned.timePunches).toBe(2);
  });

  it("catches a time punch whose crew member is gone", async () => {
    const repo = await seedSpine();
    await repo.saveTimePunch({
      id: asId<"TimePunchId">("punch-1"),
      crewMemberId: asId<"CrewMemberId">("crew-ghost"),
      inAt: NOW,
      outAt: null,
      shiftId: SHIFT,
      origin: "admin",
      adminEditedAt: null,
    });

    const report = await checkIntegrity(repo);
    expect(report.violations.map((v) => `${v.entity}.${v.ref}`)).toEqual([
      "timePunch.crewMemberId",
    ]);
  });

  it("catches a vessel pointing at a deleted home location, and allows none at all", async () => {
    const repo = await seedSpine();
    const vessels = await repo.listVessels();
    await repo.saveVessel({ ...vessels[0]!, homeLocationId: asId<"LocationId">("loc-ghost") });
    const report = await checkIntegrity(repo);
    expect(report.violations).toContainEqual({
      entity: "vessel",
      id: vessels[0]!.id as string,
      ref: "homeLocationId",
      missingId: "loc-ghost",
    });

    // Undefined is legitimate — not every vessel has a home berth.
    const { homeLocationId: _dropped, ...noHome } = vessels[0]!;
    await repo.saveVessel(noHome);
    expect((await checkIntegrity(repo)).ok).toBe(true);
  });

  it("checks an audit event's actor when it is an ADMIN — that is the kind carrying a crew id", async () => {
    // `admin` is the only actorKind whose `actorId` is a crew id (domain/audit.ts: "the admin's
    // crew id for `admin`, a source tag for `importer`, undefined for `engine`/`crew`-self").
    // Admins are crew (DEC-092), so a departed admin leaves a dangling actor.
    const repo = await seedSpine();
    await repo.appendAuditEvent({
      id: asId<"AuditEventId">("audit-admin"),
      crewMemberId: CREW,
      actorKind: "admin",
      actorId: "crew-ghost",
      type: "crew_added",
      timestamp: NOW,
      metadata: {},
    });
    const report = await checkIntegrity(repo);
    expect(report.violations).toContainEqual({
      entity: "auditEvent",
      id: "audit-admin",
      ref: "actorId",
      missingId: "crew-ghost",
    });
  });

  it("ignores an importer's actorId — a source tag, not a crew id", async () => {
    const repo = await seedSpine();
    await repo.appendAuditEvent({
      id: asId<"AuditEventId">("audit-import"),
      crewMemberId: CREW,
      actorKind: "importer",
      actorId: "xola",
      type: "shift_changed",
      timestamp: NOW,
      metadata: {},
    });
    expect((await checkIntegrity(repo)).ok).toBe(true);
  });
});
