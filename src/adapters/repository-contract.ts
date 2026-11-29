/**
 * The Repository contract (DEC-020). One behavioral suite, run against BOTH the
 * in-memory double and the Postgres adapter — if both pass identically, the
 * in-memory adapter is provably contract-equivalent, so the fast domain tests
 * that lean on it are trustworthy. This is the parity guard that makes "test on
 * in-memory, run on Postgres" honest rather than hand-wavy.
 *
 * Not a test file itself (no `.test`): it exports a function that registers the
 * describe/it blocks; each adapter's test file calls it with a fresh-repo factory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkIntegrity } from "../admin/integrity.js";
import { asId } from "../domain/ids.js";
import type {
  AddOn,
  Customer,
  Admin,
  Ask,
  Block,
  BookingCode,
  Credential,
  CrewMember,
  Event,
  Gratuity,
  Location,
  LoginCode,
  Offering,
  SmsConsent,
  GuestContact,
  PtoWindow,
  TimePunch,
  TimePunchEdit,
  NewRefundRecord,
  Payment,
  RefundLeg,
  Reservation,
  RoleType,
  Seat,
  Shift,
  Vessel,
} from "../domain/entities.js";
import { eventIdForSlot } from "../reservations/availability.js";
import type { ReliabilityEvent } from "../domain/reliability.js";
import type { TrailEvent } from "../domain/reservation-trail.js";
import type { ImportRun, ImportRunItem } from "../import/import-audit.js";
import type { Message, Participant, Thread } from "../messaging/entities.js";
import type { Subject } from "../domain/entities.js";
import { subjectKey } from "../domain/subject.js";
import type { Repository } from "../ports/repository.js";

const TENANT = asId<"TenantId">("tenant-x");
const CAPTAIN = asId<"RoleTypeId">("role-captain");
const VESSEL = asId<"VesselId">("vessel-x");
const CREW = asId<"CrewMemberId">("crew-a");
const EVENT = asId<"EventId">("evt-1");
const SHIFT = asId<"ShiftId">("shift-1");
const SEAT = asId<"SeatId">("seat-1");
const CREW_B = asId<"CrewMemberId">("crew-b");
const THREAD = asId<"ThreadId">("thread-1");

const roleType = (): RoleType => ({ id: CAPTAIN, tenantId: TENANT, name: "captain" });
const vessel = (): Vessel => ({
  id: VESSEL,
  name: "Hops",
  coiMaxPax: 12,
  manning: [{ roleTypeId: CAPTAIN, count: 2 }],
});
const crew = (over: Partial<CrewMember> = {}): CrewMember => ({
  id: CREW,
  name: "Quint",
  phone: "555",
  ratings: [CAPTAIN],
  status: "active",
  reliabilityScore: null,
  ...over,
});
const credential = (): Credential => ({
  id: asId<"CredentialId">("cred-1"),
  crewMemberId: CREW,
  type: "MMC",
  expiry: "2026-12-31",
});
const pto = (): PtoWindow => ({
  id: asId<"PtoWindowId">("pto-1"),
  crewMemberId: CREW,
  start: "2026-07-01",
  end: "2026-07-05",
});
const punch = (over: Partial<TimePunch> = {}): TimePunch => ({
  id: asId<"TimePunchId">("punch-1"),
  crewMemberId: CREW,
  inAt: "2026-07-15T13:00:00.000Z",
  outAt: null,
  shiftId: null,
  origin: "crew",
  adminEditedAt: null,
  ...over,
});
const event = (over: Partial<Event> = {}): Event => ({
  id: EVENT,
  vesselId: VESSEL,
  date: "2026-07-01",
  time: "14:00",
  capacity: 12,
  status: "scheduled",
  source: "xola",
  ...over,
});
const reservation = (over: Partial<Reservation> = {}): Reservation => ({
  id: asId<"ReservationId">("resv-1"),
  eventId: EVENT,
  customerName: "Brody",
  partySize: 4,
  status: "booked",
  source: "xola",
  ...over,
});
const shift = (over: Partial<Shift> = {}): Shift => ({
  id: SHIFT,
  vesselId: VESSEL,
  date: "2026-07-01",
  state: "Pending",
  eventIds: [EVENT],
  ...over,
});
const seat = (over: Partial<Seat> = {}): Seat => ({
  id: SEAT,
  shiftId: SHIFT,
  role: CAPTAIN,
  kind: "required",
  state: "Open",
  ...over,
});
const ask = (over: Partial<Ask> = {}): Ask => ({
  id: asId<"AskId">("ask-1"),
  seatId: SEAT,
  crewMemberId: CREW,
  channel: "push",
  sentAt: "2026-07-01T12:00:00.000Z",
  ...over,
});
const admin = (over: Partial<Admin> = {}): Admin => ({
  id: CREW,
  handle: "cap",
  name: "Cap Ahab",
  active: true,
  createdAt: "2026-07-01T12:00:00.000Z",
  deactivatedAt: null,
  ...over,
});
const loginCode = (over: Partial<LoginCode> = {}): LoginCode => ({
  subjectKind: "crew",
  subjectId: CREW,
  codeHash: "code-hash-1",
  createdAt: "2026-07-01T12:00:00.000Z",
  expiresAt: "2026-07-01T12:10:00.000Z",
  attempts: 0,
  ...over,
});
/** A failure window wide enough to never be the thing under test (DEC-142). */
const WIDE_WINDOW = {
  startsAt: "2026-01-01T00:00:00.000Z",
  now: "2026-07-01T12:00:00.000Z",
  max: 1_000,
};
/** A presented hash that never matches the stored `code-hash-1` — i.e. a WRONG guess. The
 *  window/attempt bounds apply to these; a correct-code claim is exercised separately (#801). */
const WRONG_HASH = "not-the-stored-code";
/** The pending clock (14.4). `SINCE` is what every `bookPendingIfHullFree` call passes as its
 *  `pendingLiveSince`: NOW − the 15-minute payment window. Cases with no pending row are
 *  indifferent to it; the 14.4 block builds its rows around it. */
const NOW = "2026-06-01T12:00:00.000Z";
const SINCE = "2026-06-01T11:45:00.000Z";
const importRun = (over: Partial<ImportRun> = {}): ImportRun => ({
  id: asId<"ImportRunId">("run-1"),
  source: "manual-pull",
  ranAt: "2026-07-01T12:00:00.000Z",
  window: { start: "2026-06-30", end: "2026-07-07" },
  summary: {
    ordersFetched: 5,
    eventsFetched: 4,
    boatedEvents: 4,
    excludedResources: 0,
    recordsMapped: 5,
    mapSkipped: 0,
    eventsCreated: 2,
    reservationsAdded: 2,
    reservationsUpdated: 1,
    reservationsNewlyCancelled: 0,
    shiftsCreated: 2,
    shiftsCancelled: 0,
    seatsCreated: 4,
    seatsPruned: 0,
    seatsStranded: 0,
    unmappedResources: [{ reason: "unknown resource xyz" }],
    skipped: [],
    bookedNoBoat: [],
    warnings: ["heads up"],
    assignments: [{ date: "2026-07-01", boats: [] }],
    splitDaysChanged: [],
  },
  ...over,
});
const importRunItems = (): ImportRunItem[] => [
  {
    id: asId<"ImportRunItemId">("run-1-item-0000"),
    runId: asId<"ImportRunId">("run-1"),
    kind: "reservation_added",
    refId: "resv-a",
    label: "Brody",
  },
  {
    id: asId<"ImportRunItemId">("run-1-item-0001"),
    runId: asId<"ImportRunId">("run-1"),
    kind: "shift_created",
    refId: "shift-x-2026-07-01",
    label: null,
  },
];
const thread = (over: Partial<Thread> = {}): Thread => ({
  id: THREAD,
  tenantId: TENANT,
  kind: "dm",
  scopeRef: null,
  createdAt: "2026-07-01T12:00:00.000Z",
  ...over,
});
const participant = (over: Partial<Participant> = {}): Participant => ({
  id: asId<"ParticipantId">("part-1"),
  threadId: THREAD,
  crewMemberId: CREW,
  ...over,
});
const message = (over: Partial<Message> = {}): Message => ({
  id: asId<"MessageId">("msg-1"),
  threadId: THREAD,
  senderId: String(CREW),
  senderKind: "crew",
  body: "hello",
  createdAt: "2026-07-01T12:00:00.000Z",
  priority: false,
  ...over,
});
const relEvent = (id: string, type: ReliabilityEvent["type"]): ReliabilityEvent => ({
  id: asId<"ReliabilityEventId">(id),
  crewMemberId: CREW,
  type,
  timestamp: "2026-07-01T12:00:00.000Z",
  metadata: { seatId: SEAT, shiftId: SHIFT },
});

/**
 * Register the contract against one adapter. `makeFreshRepo` must return a repo
 * with clean state every call (in-memory: a new instance; Postgres: truncate +
 * the shared pool).
 */
export function runRepositoryContract(
  label: string,
  makeFreshRepo: () => Promise<Repository>,
): void {
  describe(`Repository contract — ${label}`, () => {
    let repo: Repository;
    beforeEach(async () => {
      repo = await makeFreshRepo();
    });

    it("role types: round-trip + list filtered by tenant", async () => {
      await repo.saveRoleType(roleType());
      await repo.saveRoleType({
        id: asId<"RoleTypeId">("role-other"),
        tenantId: asId<"TenantId">("tenant-y"),
        name: "mate",
      });
      expect(await repo.getRoleType(CAPTAIN)).toEqual(roleType());
      const list = await repo.listRoleTypes(TENANT);
      expect(list).toEqual([roleType()]); // tenant-y row excluded
    });

    it("vessel: round-trip incl. manning jsonb; upsert updates", async () => {
      await repo.saveVessel(vessel());
      expect(await repo.getVessel(VESSEL)).toEqual(vessel());
      await repo.saveVessel({ ...vessel(), name: "Lager", coiMaxPax: 14 });
      const updated = await repo.getVessel(VESSEL);
      expect(updated).toMatchObject({ name: "Lager", coiMaxPax: 14 });
      expect((await repo.listVessels())).toHaveLength(1); // upsert, not insert
    });

    it("crew: optional fields present and absent round-trip; null score preserved", async () => {
      await repo.saveCrewMember(crew()); // minimal — no email/boost/override
      const got = await repo.getCrewMember(CREW);
      expect(got).toEqual(crew());
      expect(got!.reliabilityScore).toBeNull();
      expect("email" in got!).toBe(false); // omitted, not undefined
      expect("weekdaysOff" in got!).toBe(false); // #411: absent = never off, omitted not []
      // Now with the optionals set (incl. a recurring weekday-off set, #411).
      await repo.saveCrewMember(
        crew({
          email: "q@x.io",
          manualBoost: 3,
          protocolOverride: "assign_then_confirm",
          reliabilityScore: 7,
          weekdaysOff: [5, 6],
        }),
      );
      expect(await repo.getCrewMember(CREW)).toEqual(
        crew({
          email: "q@x.io",
          manualBoost: 3,
          protocolOverride: "assign_then_confirm",
          reliabilityScore: 7,
          weekdaysOff: [5, 6],
        }),
      );
    });

    it("crew: Gusto identity round-trips + updateCrewGusto is targeted (DEC-124, 12.3b)", async () => {
      await repo.saveCrewMember(crew({ reliabilityScore: 7 })); // no gusto
      expect("gusto" in (await repo.getCrewMember(CREW))!).toBe(false); // omitted, not null
      const gusto = { firstName: "Ann", lastName: "Alpha", title: "Captain", employeeId: "E1" };
      await repo.saveCrewMember(crew({ gusto, reliabilityScore: 7 }));
      expect((await repo.getCrewMember(CREW))!.gusto).toEqual(gusto);
      // targeted update: sets gusto only, leaves reliabilityScore untouched (DEC-094)
      const g2 = { firstName: "Ann", lastName: "Beta", title: "Mate", employeeId: "E2" };
      const updated = await repo.updateCrewGusto(CREW, g2);
      expect(updated).toMatchObject({ gusto: g2, reliabilityScore: 7 });
      expect(await repo.updateCrewGusto(CREW_B, g2)).toBeNull(); // unknown id
    });

    it("updateCrewWeekdaysOff: replaces the set, clears to omitted, leaves score/status (DEC-094/119)", async () => {
      await repo.saveCrewMember(crew({ reliabilityScore: 7, status: "inactive" }));
      const set = await repo.updateCrewWeekdaysOff(CREW, [6]);
      expect(set).toMatchObject({ weekdaysOff: [6], reliabilityScore: 7, status: "inactive" });
      // Clearing to [] round-trips as omitted (never off), engine fields untouched.
      await repo.updateCrewWeekdaysOff(CREW, []);
      const got = await repo.getCrewMember(CREW);
      expect("weekdaysOff" in got!).toBe(false);
      expect(got).toMatchObject({ reliabilityScore: 7, status: "inactive" });
      expect(await repo.updateCrewWeekdaysOff(CREW_B, [1])).toBeNull();
    });

    it("updateCrewContact: touches only passed columns; leaves score/status/ratings (DEC-094)", async () => {
      await repo.saveCrewMember(
        crew({ email: "old@x.io", reliabilityScore: 7, manualBoost: 3, status: "active" }),
      );
      // Fix only the phone — the engine-owned fields must survive (the lost-update
      // the whole-row read-modify-write would have caused).
      const updated = await repo.updateCrewContact(CREW, { phone: "+15035550199" });
      expect(updated).toMatchObject({ phone: "+15035550199", reliabilityScore: 7, manualBoost: 3 });
      const got = await repo.getCrewMember(CREW);
      expect(got).toEqual(
        crew({ email: "old@x.io", phone: "+15035550199", reliabilityScore: 7, manualBoost: 3 }),
      );
      // email: null clears; an unknown id returns null.
      await repo.updateCrewContact(CREW, { email: null });
      expect("email" in (await repo.getCrewMember(CREW))!).toBe(false);
      expect(await repo.updateCrewContact(CREW_B, { name: "x" })).toBeNull();
    });

    it("setCrewStatus: flips active↔inactive↔archived; unknown id → null", async () => {
      await repo.saveCrewMember(crew({ status: "active", reliabilityScore: 5 }));
      const disabled = await repo.setCrewStatus(CREW, "inactive");
      expect(disabled).toMatchObject({ status: "inactive", reliabilityScore: 5 });
      expect((await repo.getCrewMember(CREW))!.status).toBe("inactive");
      expect((await repo.setCrewStatus(CREW, "active"))!.status).toBe("active");
      // archived round-trips too (#323, DEC-096) — a plain text column, no enum.
      expect((await repo.setCrewStatus(CREW, "archived"))!.status).toBe("archived");
      expect((await repo.getCrewMember(CREW))!.status).toBe("archived");
      expect((await repo.setCrewStatus(CREW, "active"))!.status).toBe("active");
      expect(await repo.setCrewStatus(CREW_B, "inactive")).toBeNull();
    });

    it("addCrewMemberWithCredential: member + credential land together", async () => {
      const cred = {
        id: asId<"CredentialId">("cred-crew-b-mmc"),
        crewMemberId: CREW_B,
        type: "MMC" as const,
        expiry: "2099-12-31",
      };
      await repo.addCrewMemberWithCredential(crew({ id: CREW_B, name: "New Hire" }), cred);
      expect((await repo.getCrewMember(CREW_B))!.name).toBe("New Hire");
      expect(await repo.listCredentialsForCrew(CREW_B)).toEqual([cred]);
    });

    it("credentials: save/get/listForCrew/remove", async () => {
      await repo.saveCredential(credential());
      expect(await repo.getCredential(asId<"CredentialId">("cred-1"))).toEqual(credential());
      expect(await repo.listCredentialsForCrew(CREW)).toEqual([credential()]);
      await repo.removeCredential(asId<"CredentialId">("cred-1"));
      expect(await repo.listCredentialsForCrew(CREW)).toEqual([]);
    });

    it("pto windows: save + listForCrew", async () => {
      await repo.savePtoWindow(pto());
      expect(await repo.listPtoWindowsForCrew(CREW)).toEqual([pto()]);
    });

    it("pto windows: remove drops it from both lists; second remove is a no-op", async () => {
      await repo.savePtoWindow(pto());
      await repo.removePtoWindow(asId<"PtoWindowId">("pto-1"));
      expect(await repo.listPtoWindowsForCrew(CREW)).toEqual([]);
      expect(await repo.listAllPtoWindows()).toEqual([]);
      // Idempotent — removing an absent id must not throw (surfaces double-submit).
      await repo.removePtoWindow(asId<"PtoWindowId">("pto-1"));
    });

    it("time punches: round-trip with every optional both null and set (§2.9)", async () => {
      await repo.saveCrewMember(crew()); // FK: a punch without a person is meaningless
      await repo.saveTimePunch(punch());
      expect(await repo.getTimePunch(asId<"TimePunchId">("punch-1"))).toEqual(punch());

      const full = punch({
        id: asId<"TimePunchId">("punch-2"),
        inAt: "2026-07-16T13:00:00.000Z",
        outAt: "2026-07-16T21:30:00.000Z",
        shiftId: SHIFT,
        origin: "admin",
        adminEditedAt: "2026-07-17T09:00:00.000Z",
      });
      await repo.saveTimePunch(full);
      expect(await repo.getTimePunch(asId<"TimePunchId">("punch-2"))).toEqual(full);
    });

    it("time punches: getOpenPunchForCrew finds the open one and nothing once closed", async () => {
      await repo.saveCrewMember(crew());
      await repo.saveTimePunch(punch());
      expect(await repo.getOpenPunchForCrew(CREW)).toEqual(punch());

      await repo.saveTimePunch(punch({ outAt: "2026-07-15T21:00:00.000Z" }));
      expect(await repo.getOpenPunchForCrew(CREW)).toBeNull();
    });

    it("time punches: getOpenPunchForCrew is scoped per crew member", async () => {
      await repo.saveCrewMember(crew());
      await repo.saveCrewMember(crew({ id: CREW_B, name: "Hooper" }));
      await repo.saveTimePunch(punch({ crewMemberId: CREW_B }));
      expect(await repo.getOpenPunchForCrew(CREW)).toBeNull();
      expect(await repo.getOpenPunchForCrew(CREW_B)).toMatchObject({ crewMemberId: CREW_B });
    });

    it("time punches: listForCrew is newest-first and excludes other people", async () => {
      await repo.saveCrewMember(crew());
      await repo.saveCrewMember(crew({ id: CREW_B, name: "Hooper" }));
      await repo.saveTimePunch(
        punch({ id: asId<"TimePunchId">("p-old"), inAt: "2026-07-10T13:00:00.000Z", outAt: "2026-07-10T20:00:00.000Z" }),
      );
      await repo.saveTimePunch(
        punch({ id: asId<"TimePunchId">("p-new"), inAt: "2026-07-20T13:00:00.000Z", outAt: "2026-07-20T20:00:00.000Z" }),
      );
      await repo.saveTimePunch(punch({ id: asId<"TimePunchId">("p-theirs"), crewMemberId: CREW_B }));

      expect((await repo.listTimePunchesForCrew(CREW)).map((p) => String(p.id))).toEqual([
        "p-new",
        "p-old",
      ]);
    });

    it("time punches: listBetween is half-open [from, to) so midnight isn't double-counted", async () => {
      await repo.saveCrewMember(crew());
      // All saved CLOSED so the one-open-punch index doesn't refuse the batch.
      await repo.saveTimePunch(
        punch({ id: asId<"TimePunchId">("p-before"), inAt: "2026-07-14T23:59:59.999Z", outAt: "2026-07-15T01:00:00.000Z" }),
      );
      await repo.saveTimePunch(
        punch({ id: asId<"TimePunchId">("p-lower"), inAt: "2026-07-15T00:00:00.000Z", outAt: "2026-07-15T08:00:00.000Z" }),
      );
      await repo.saveTimePunch(
        punch({ id: asId<"TimePunchId">("p-upper"), inAt: "2026-07-16T00:00:00.000Z", outAt: "2026-07-16T08:00:00.000Z" }),
      );

      const rows = await repo.listTimePunchesBetween(
        "2026-07-15T00:00:00.000Z",
        "2026-07-16T00:00:00.000Z",
      );
      // Lower bound included, upper bound excluded.
      expect(rows.map((p) => String(p.id))).toEqual(["p-lower"]);
    });

    it("time punches: listAll spans every crew member — the diagnostic's scan (#584)", async () => {
      await repo.saveCrewMember(crew());
      await repo.saveCrewMember(crew({ id: CREW_B, name: "Hooper" }));
      await repo.saveTimePunch(punch());
      await repo.saveTimePunch(punch({ id: asId<"TimePunchId">("punch-2"), crewMemberId: CREW_B }));

      expect((await repo.listAllTimePunches()).map((p) => String(p.id)).sort()).toEqual([
        "punch-1",
        "punch-2",
      ]);
    });

    it("time punch edits: append-only round-trip, oldest first, per punch", async () => {
      await repo.saveCrewMember(crew());
      const edit = (id: string, at: string, over: Partial<TimePunchEdit> = {}): TimePunchEdit => ({
        id: asId<"TimePunchEditId">(id),
        timePunchId: asId<"TimePunchId">("punch-1"),
        actorKind: "crew",
        actorId: CREW,
        at,
        action: "changed",
        fromInAt: "2026-07-15T13:00:00.000Z",
        fromOutAt: null,
        toInAt: "2026-07-15T13:00:00.000Z",
        toOutAt: "2026-07-15T21:00:00.000Z",
        reason: "forgot to clock out",
        ...over,
      });

      await repo.appendTimePunchEdit(edit("e2", "2026-07-16T15:00:00.000Z"));
      await repo.appendTimePunchEdit(edit("e1", "2026-07-16T14:00:00.000Z"));
      await repo.appendTimePunchEdit(
        edit("e-other", "2026-07-16T16:00:00.000Z", {
          timePunchId: asId<"TimePunchId">("punch-2"),
        }),
      );

      // Oldest first — the order it happened in — and scoped to the one punch.
      const trail = await repo.listTimePunchEdits(asId<"TimePunchId">("punch-1"));
      expect(trail.map((e) => String(e.id))).toEqual(["e1", "e2"]);
      expect(trail[0]).toEqual(edit("e1", "2026-07-16T14:00:00.000Z"));
    });

    it("time punch edits: a created row has no before, a deleted row no after", async () => {
      await repo.saveCrewMember(crew());
      const base = {
        timePunchId: asId<"TimePunchId">("punch-1"),
        actorKind: "admin" as const,
        actorId: CREW,
        reason: "",
      };
      const created: TimePunchEdit = {
        ...base,
        id: asId<"TimePunchEditId">("e-new"),
        at: "2026-07-16T14:00:00.000Z",
        action: "created",
        fromInAt: null,
        fromOutAt: null,
        toInAt: "2026-07-15T13:00:00.000Z",
        toOutAt: null,
      };
      const deleted: TimePunchEdit = {
        ...base,
        id: asId<"TimePunchEditId">("e-del"),
        at: "2026-07-16T15:00:00.000Z",
        action: "deleted",
        fromInAt: "2026-07-15T13:00:00.000Z",
        fromOutAt: "2026-07-15T21:00:00.000Z",
        toInAt: null,
        toOutAt: null,
      };
      await repo.appendTimePunchEdit(created);
      await repo.appendTimePunchEdit(deleted);

      expect(await repo.listTimePunchEdits(asId<"TimePunchId">("punch-1"))).toEqual([
        created,
        deleted,
      ]);
    });

    it("time punch edits: the trail OUTLIVES the punch it describes (#635)", async () => {
      // The reason this table carries no FK to time_punches: after a delete, the
      // `deleted` row is the only evidence those hours ever existed.
      await repo.saveCrewMember(crew());
      await repo.saveTimePunch(punch());
      await repo.appendTimePunchEdit({
        id: asId<"TimePunchEditId">("e-del"),
        timePunchId: asId<"TimePunchId">("punch-1"),
        actorKind: "crew",
        actorId: CREW,
        at: "2026-07-16T15:00:00.000Z",
        action: "deleted",
        fromInAt: "2026-07-15T13:00:00.000Z",
        fromOutAt: null,
        toInAt: null,
        toOutAt: null,
        reason: "double punch",
      });

      await repo.removeTimePunch(asId<"TimePunchId">("punch-1"));

      expect(await repo.getTimePunch(asId<"TimePunchId">("punch-1"))).toBeNull();
      expect(await repo.listTimePunchEdits(asId<"TimePunchId">("punch-1"))).toHaveLength(1);
    });

    it("time punches: remove drops it; second remove is a no-op", async () => {
      await repo.saveCrewMember(crew());
      await repo.saveTimePunch(punch());
      await repo.removeTimePunch(asId<"TimePunchId">("punch-1"));
      expect(await repo.getTimePunch(asId<"TimePunchId">("punch-1"))).toBeNull();
      expect(await repo.listTimePunchesForCrew(CREW)).toEqual([]);
      // Idempotent — surfaces double-submit.
      await repo.removeTimePunch(asId<"TimePunchId">("punch-1"));
    });

    it("events: round-trip + list; dock optional present and absent", async () => {
      await repo.saveEvent(event()); // no dock
      const got = await repo.getEvent(EVENT);
      expect(got).toEqual(event());
      expect("dock" in got!).toBe(false); // omitted, not undefined
      expect(await repo.listEvents()).toEqual([event()]);
      await repo.saveEvent(event({ dock: "Pier 9, Lake Union" }));
      expect(await repo.getEvent(EVENT)).toEqual(event({ dock: "Pier 9, Lake Union" }));
    });

    it("events: source + price round-trip; price optional (DEC-106/112)", async () => {
      await repo.saveEvent(event()); // 'xola' default, no price
      const got = await repo.getEvent(EVENT);
      expect(got!.source).toBe("xola");
      expect("price" in got!).toBe(false); // omitted, not undefined
      const priced = event({ source: "muster", price: 49900 }); // $499.00 in cents
      await repo.saveEvent(priced);
      expect(await repo.getEvent(EVENT)).toEqual(priced);
    });

    it("events: durationMinutes round-trips and stays omitted when absent (#570)", async () => {
      await repo.saveEvent(event()); // Xola-sourced: no length, permanently
      const bare = await repo.getEvent(EVENT);
      expect("durationMinutes" in bare!).toBe(false); // omitted, not undefined
      // A null column must not surface as `durationMinutes: undefined` — the
      // fallback in `eventDurationMinutes` keys on absence, and the shift end (and
      // so the completion sweep) is downstream of it.
      const charter = event({ source: "muster", durationMinutes: 240 });
      await repo.saveEvent(charter);
      expect(await repo.getEvent(EVENT)).toEqual(charter);
      expect((await repo.listEvents())[0]!.durationMinutes).toBe(240);
    });

    /**
     * The two keyed reads that let `formShifts` state which vessel-days it covers (#999).
     *
     * Pinned in the contract rather than against one adapter because the whole point is that
     * in-memory and Postgres agree: a scoped formation run that returns a different set on
     * Postgres than it does in the tests is a production-only bug in the engine's core loop.
     */
    it("vessel-days: listEventsForVesselDays returns BOTH statuses for the days asked for (#999)", async () => {
      // The cancelled one is load-bearing, not thoroughness. A vessel-day whose every event has
      // cancelled must still be VISITED so its shift derives to `Cancelled` — a read that filtered
      // to `scheduled` would silently leave a dead shift live on the board forever.
      await repo.saveEvent(event({ id: asId<"EventId">("evt-live"), time: "09:00" }));
      await repo.saveEvent(
        event({ id: asId<"EventId">("evt-dead"), time: "11:00", status: "cancelled" }),
      );
      // Same boat, a different day — must NOT come back.
      await repo.saveEvent(event({ id: asId<"EventId">("evt-other-day"), date: "2026-07-02" }));
      // Same day, a different boat — must NOT come back.
      await repo.saveEvent(
        event({ id: asId<"EventId">("evt-other-boat"), vesselId: asId<"VesselId">("vessel-y") }),
      );

      const got = await repo.listEventsForVesselDays([{ vesselId: VESSEL, date: "2026-07-01" }]);
      expect(got.map((e) => String(e.id)).sort()).toEqual(["evt-dead", "evt-live"]);
    });

    it("vessel-days: listEventsForVesselDays takes many days, and none is not all (#999)", async () => {
      await repo.saveEvent(event({ id: asId<"EventId">("evt-a"), date: "2026-07-01" }));
      await repo.saveEvent(event({ id: asId<"EventId">("evt-b"), date: "2026-07-05" }));
      await repo.saveEvent(event({ id: asId<"EventId">("evt-c"), date: "2026-07-09" }));

      const two = await repo.listEventsForVesselDays([
        { vesselId: VESSEL, date: "2026-07-01" },
        { vesselId: VESSEL, date: "2026-07-09" },
      ]);
      expect(two.map((e) => String(e.id)).sort()).toEqual(["evt-a", "evt-c"]);

      // An empty scope means "no vessel-days", never "every vessel-day". Getting this backwards
      // turns a caller with nothing to form into a full-fleet sweep — the exact thing #999 removes.
      expect(await repo.listEventsForVesselDays([])).toEqual([]);
    });

    it("vessel-days: listActiveVesselDays unions a date window with every non-terminal shift (#999)", async () => {
      // The window half: events inside it, by date.
      await repo.saveEvent(event({ id: asId<"EventId">("evt-in"), date: "2026-07-05" }));
      await repo.saveEvent(event({ id: asId<"EventId">("evt-late"), date: "2026-08-20" }));

      // The shift half, and the correction this test exists for: a shift that has aged PAST the
      // window is still repaired, as long as it is not terminal. Without this a vessel-day that
      // goes bad and then ages out is never fixed — the window moves on without it, and the
      // failure becomes permanent at exactly the moment it stops being reported.
      await repo.saveShift({
        id: asId<"ShiftId">("shift-old-live"),
        vesselId: VESSEL,
        date: "2025-01-01",
        state: "Filling",
        eventIds: [],
      });
      // ...and a terminal one from the same era must NOT come back, or the set never drains.
      await repo.saveShift({
        id: asId<"ShiftId">("shift-old-done"),
        vesselId: VESSEL,
        date: "2025-01-02",
        state: "Completed",
        eventIds: [],
      });

      const days = await repo.listActiveVesselDays("2026-07-01", "2026-07-31");
      const keys = days.map((d) => `${d.vesselId}|${d.date}`).sort();
      expect(keys).toEqual([`${VESSEL}|2025-01-01`, `${VESSEL}|2026-07-05`]);
    });

    it("reservations: source round-trips (DEC-106)", async () => {
      await repo.saveReservation(reservation({ source: "muster" }));
      expect(
        (await repo.getReservation(asId<"ReservationId">("resv-1")))!.source,
      ).toBe("muster");
    });

    // §2.8.1 three states; §2.8.2 a pending row names a slot, not an Event, so its `eventId`
    // is null until it confirms. Written before the union and the column changed (14.2), and
    // seen failing on both — the type and the `not null` constraint.
    it("reservations: status round-trips pending | booked | cancelled (§2.8.1)", async () => {
      const rid = (s: string) => asId<"ReservationId">(s);
      for (const status of ["pending", "booked", "cancelled"] as const) {
        await repo.saveReservation(reservation({ id: rid(`resv-${status}`), source: "muster", status }));
        expect((await repo.getReservation(rid(`resv-${status}`)))!.status).toBe(status);
      }
    });

    it("reservations: a pending row round-trips a null eventId (§2.8.2)", async () => {
      await repo.saveReservation(reservation({ source: "muster", status: "pending", eventId: null }));
      expect((await repo.getReservation(asId<"ReservationId">("resv-1")))!.eventId).toBeNull();
    });

    it("reservations: source round-trips admin (§2.8.8 reaper branches on it)", async () => {
      await repo.saveReservation(reservation({ source: "admin" }));
      expect((await repo.getReservation(asId<"ReservationId">("resv-1")))!.source).toBe("admin");
    });

    // The `saveReservationIfUnclaimed` contract block that stood here is GONE (#693), and the
    // `saveBookingIfSlotFree` block that replaced it is GONE too (14.5, issue #916): confirm no
    // longer inserts a booking beside the pending row, it flips that row. The whole-boat mutex,
    // the hull-day lock and the overlap predicate all survive in `bookPendingIfHullFree`, which
    // sits below the pending-row fixtures it needs.
    const rid = (s: string) => asId<"ReservationId">(s);

    // ── The pending row (14.4, SPEC §2.8.2–2.8.4) ───────────────────────────────
    // A `pending` reservation names a slot, not an Event, and occupies the hull for its OWN frozen
    // hold minutes (§2.8.3, DEC-161). `savePendingIfHullFree` is the write under the hull-day lock:
    // it refuses an overlap with any scheduled trip or any LIVE pending row. Liveness is the
    // caller's clock — `pendingLiveSince` is "reserved after this instant" (asOf − the payment
    // window), so the adapter does no clock arithmetic of its own.
    const pendingRow = (over: Partial<Reservation> = {}): Reservation => ({
      id: rid("pend-1"),
      eventId: null,
      source: "muster",
      customerName: "Hooper",
      partySize: 2,
      status: "pending",
      vesselId: VESSEL,
      date: "2026-07-01",
      time: "14:00",
      offeringId: asId<"OfferingId">("off-1"),
      reservedAt: NOW,
      holdMinutes: 120,
      tripMinutes: 100,
      ...over,
    });

    it("reservations: the pending row's slot, durations, token, payment id and invoice round-trip (14.4)", async () => {
      await repo.saveReservation(
        pendingRow({
          holderToken: "tok-1",
          paymentIntentIds: ["pi_1"],
          invoice: {
            fareCents: 50000,
            extrasCents: 2000,
            taxCents: 4160,
            taxRateBps: 800,
            serviceFeeCents: 1560,
            serviceFeeBps: 300,
            gratuityCents: 10400,
            gratuityBps: 2000,
            totalCents: 68120,
            // Deliberately NOT `totalCents`: a deposit-mode charge (25% of the 52000 fare, plus
            // tax and fee in full, plus the whole tip). Equal to the total, this case would pass
            // against an adapter that dropped the field and rebuilt it from the components.
            amountDueNowCents: 29120,
          },
        }),
      );
      const got = (await repo.getReservation(rid("pend-1")))!;
      expect(got.eventId).toBeNull();
      expect(String(got.vesselId)).toBe(String(VESSEL));
      expect(got.date).toBe("2026-07-01");
      expect(got.time).toBe("14:00");
      expect(String(got.offeringId)).toBe("off-1");
      expect(got.reservedAt).toBe(NOW);
      expect(got.holdMinutes).toBe(120);
      expect(got.tripMinutes).toBe(100);
      expect(got.holderToken).toBe("tok-1");
      expect(got.paymentIntentIds).toEqual(["pi_1"]);
      expect(got.invoice).toEqual({
        fareCents: 50000,
        extrasCents: 2000,
        taxCents: 4160,
        taxRateBps: 800,
        serviceFeeCents: 1560,
        serviceFeeBps: 300,
        gratuityCents: 10400,
        gratuityBps: 2000,
        totalCents: 68120,
        amountDueNowCents: 29120,
      });
    });

    it("reservations: getReservationByPaymentIntentId finds the row carrying that id, null otherwise (14.4)", async () => {
      await repo.saveReservation(pendingRow({ paymentIntentIds: ["pi_find"] }));
      expect(String((await repo.getReservationByPaymentIntentId("pi_find"))!.id)).toBe("pend-1");
      expect(await repo.getReservationByPaymentIntentId("pi_none")).toBeNull();
    });

    it("reservations: getReservationByPaymentIntentId matches ANY id the row minted, not just the last (§2.8.5, 14.6)", async () => {
      // A declined-then-retried checkout carries both ids; a superseded one that succeeds late
      // must still resolve to its reservation.
      await repo.saveReservation(pendingRow({ paymentIntentIds: ["pi_declined", "pi_paid"] }));
      expect(String((await repo.getReservationByPaymentIntentId("pi_declined"))!.id)).toBe("pend-1");
      expect(String((await repo.getReservationByPaymentIntentId("pi_paid"))!.id)).toBe("pend-1");
      expect(await repo.getReservationByPaymentIntentId("pi_other")).toBeNull();
    });

    // ── recordCheckoutAttempt — the retry re-freeze (14.6, issue #946) ──────────
    // One row per checkout (§2.8.5), so a declined card is a second ATTEMPT against the row the
    // first one wrote. The buyer may have changed their answers between the two — corrected a
    // mistyped phone, added the friend who just said yes — and the invoice and the Stripe charge
    // are rebuilt from the new ones. Before #946 the row was not, so the money and the manifest
    // disagreed about the same booking.
    //
    // The rule this block pins: **the customer's answers get re-stated; the world's facts stay
    // frozen.** The second half is DEC-161 / criterion 20 — an operator editing the offering while
    // a card is being typed must not change what this booking meant.
    const INVOICE_1 = {
      fareCents: 50000,
      extrasCents: 0,
      taxCents: 4000,
      taxRateBps: 800,
      serviceFeeCents: 1500,
      serviceFeeBps: 300,
      gratuityCents: 10000,
      gratuityBps: 2000,
      totalCents: 65500,
      // Deposit-mode charge, so it differs from `totalCents` (15.4) — the two `toEqual`s below
      // then cover the new field in both directions: it must be re-frozen on a pending retry and
      // must NOT move on a booked row.
      amountDueNowCents: 28000,
    };
    /** What the builder hands back on the retry: same id and reserved time, new answers. */
    const INVOICE_2 = {
      ...INVOICE_1,
      extrasCents: 12000,
      totalCents: 77500,
      amountDueNowCents: 31000,
    };
    const firstAttempt = () =>
      pendingRow({
        customerName: "Hooper",
        partySize: 4,
        email: "hooper@example.com",
        phone: "+15550001111",
        // Two minutes before `NOW`: the first attempt is in the past, so an assertion that
        // `reservedAt` did not move to `NOW` can actually fail. Left at the fixture's default it
        // was already `NOW` and the criterion-§2.8.7 case asserted nothing.
        reservedAt: "2026-06-01T11:58:00.000Z",
        holdMinutes: 120,
        tripMinutes: 100,
        holderToken: "tok-A",
        paymentIntentIds: ["pi_declined"],
        invoice: INVOICE_1,
        updatedAt: "2026-06-01T11:58:00.000Z",
      });

    it("recordCheckoutAttempt: re-states the customer's answers — name, party, email, phone, consent, invoice (#946)", async () => {
      await repo.saveReservation(firstAttempt());
      await repo.recordCheckoutAttempt(
        pendingRow({
          ...firstAttempt(),
          customerName: "Matt Hooper",
          partySize: 6,
          email: "matt@example.com",
          // The one that hurts most: phone is identity (DEC-132) and where the booking link is
          // texted, so a mistype fixed on the retry must land or the manage link goes to a
          // stranger.
          phone: "+15550002222",
          invoice: INVOICE_2,
          updatedAt: NOW,
        }),
        "pi_paid",
      );
      const got = (await repo.getReservation(rid("pend-1")))!;
      expect(got.customerName).toBe("Matt Hooper");
      expect(got.partySize).toBe(6);
      expect(got.email).toBe("matt@example.com");
      expect(got.phone).toBe("+15550002222");
      expect(got.invoice).toEqual(INVOICE_2);
      expect(got.updatedAt).toBe(NOW);
      // Additive, oldest first: the superseded intent still resolves to this row (§2.8.5).
      expect(got.paymentIntentIds).toEqual(["pi_declined", "pi_paid"]);
    });

    it("recordCheckoutAttempt: an answer the buyer CLEARED is cleared on the row, not carried forward (#946)", async () => {
      // The branch the two adapters express in opposite idioms — `delete` on one side, a NULL
      // parameter on the other — and therefore the one they would silently drift on. It is a real
      // path: `actions.ts` drops `email` entirely when the field is submitted empty, so a buyer
      // who typed an address, got declined, and cleared it before retrying takes it.
      //
      // Note the asymmetry this pins: `invoice` and `updatedAt` two columns above COALESCE (an
      // attempt without them leaves the frozen ones standing), because a missing invoice is a
      // builder defect rather than an answer. A missing email IS an answer.
      const { email: _cleared, ...withoutEmail } = firstAttempt();
      await repo.saveReservation(firstAttempt());
      await repo.recordCheckoutAttempt({ ...withoutEmail, updatedAt: NOW }, "pi_paid");
      const got = (await repo.getReservation(rid("pend-1")))!;
      expect(got.email).toBeUndefined();
      expect(got.phone).toBe("+15550001111"); // the one they DID resubmit is untouched
    });

    it("recordCheckoutAttempt: leaves the WORLD's facts frozen — durations, reserved time, slot (DEC-161, §2.8.7)", async () => {
      await repo.saveReservation(firstAttempt());
      await repo.recordCheckoutAttempt(
        pendingRow({
          ...firstAttempt(),
          // Everything below is what an attempt built against a CHANGED world would carry. None of
          // it may land: the durations decide what the hull owes this booking, and moving
          // `reservedAt` would let a resubmit park the boat forever.
          holdMinutes: 240,
          tripMinutes: 200,
          reservedAt: NOW,
          updatedAt: NOW,
        }),
        "pi_paid",
      );
      const got = (await repo.getReservation(rid("pend-1")))!;
      expect(got.holdMinutes).toBe(120);
      expect(got.tripMinutes).toBe(100);
      expect(got.reservedAt).toBe("2026-06-01T11:58:00.000Z");
      expect(got.holderToken).toBe("tok-A");
      expect(String(got.vesselId)).toBe(String(VESSEL));
      expect(got.time).toBe("14:00");
    });

    it("recordCheckoutAttempt: a NULL payment id appends nothing and still re-freezes (15.8)", async () => {
      // A retry that reused the intent it already had minted no new id. The answers and the
      // invoice must still re-freeze, and the id list must be untouched.
      //
      // **This case exists for Postgres specifically.** `array_append(arr, NULL)` appends a NULL
      // ELEMENT rather than raising, so an unguarded version would leave `{pi_declined, NULL}` on
      // the row — and `getReservationByPaymentIntentId` matches with `@>`, so the damage would be
      // silent until something tried to read that element. The in-memory double cannot show that.
      await repo.saveReservation(firstAttempt());
      await repo.recordCheckoutAttempt(
        pendingRow({ ...firstAttempt(), customerName: "Matt Hooper", invoice: INVOICE_2, updatedAt: NOW }),
        null,
      );
      const got = (await repo.getReservation(rid("pend-1")))!;
      expect(got.paymentIntentIds).toEqual(["pi_declined"]); // no new id, and no NULL element
      expect(got.customerName).toBe("Matt Hooper"); // the answers still re-froze
      expect(got.invoice).toEqual(INVOICE_2);
    });

    // ── The deposit's columns (issue #1250) ─────────────────────────────────────
    const DUE = "2026-06-01T18:00:00.000Z";
    const RELEASE = "2026-06-10T18:00:00.000Z";

    it("AC8: recordCheckoutAttempt re-freezes the balance dates with the invoice, and clears them when the attempt has none", async () => {
      await repo.saveReservation(firstAttempt());
      await repo.recordCheckoutAttempt(
        { ...firstAttempt(), balanceDueAt: DUE, balanceReleaseAt: RELEASE, updatedAt: NOW },
        "pi_paid",
      );
      const set = (await repo.getReservation(rid("pend-1")))!;
      expect(set.balanceDueAt).toBe(DUE);
      expect(set.balanceReleaseAt).toBe(RELEASE);

      // A retry that pays in full leaves no balance, so the dates go with it.
      await repo.recordCheckoutAttempt({ ...firstAttempt(), updatedAt: NOW }, null);
      const cleared = (await repo.getReservation(rid("pend-1")))!;
      expect(cleared.balanceDueAt).toBeUndefined();
      expect(cleared.balanceReleaseAt).toBeUndefined();
    });

    it("AC9: recordCheckoutAttempt stores the provider customer once and keeps the first", async () => {
      await repo.saveReservation(firstAttempt());
      await repo.recordCheckoutAttempt({ ...firstAttempt(), stripeCustomerId: "cus_first", updatedAt: NOW }, "pi_paid");
      expect((await repo.getReservation(rid("pend-1")))!.stripeCustomerId).toBe("cus_first");

      // Neither a different id nor an attempt without one replaces it.
      await repo.recordCheckoutAttempt({ ...firstAttempt(), stripeCustomerId: "cus_second", updatedAt: NOW }, null);
      await repo.recordCheckoutAttempt({ ...firstAttempt(), updatedAt: NOW }, null);
      expect((await repo.getReservation(rid("pend-1")))!.stripeCustomerId).toBe("cus_first");
    });

    // From review (2026-11-10): the customer is stored the moment it is created, before the intent
    // is minted, so a retry after a failed mint finds it on the row rather than re-sending
    // `customer_<reservationId>` with the restated name — which Stripe refuses.
    it("AC9: saveStripeCustomerId stores the provider customer on the row and keeps the first", async () => {
      await repo.saveReservation(firstAttempt());
      await repo.saveStripeCustomerId(rid("pend-1"), "cus_first");
      expect((await repo.getReservation(rid("pend-1")))!.stripeCustomerId).toBe("cus_first");

      await repo.saveStripeCustomerId(rid("pend-1"), "cus_second");
      expect((await repo.getReservation(rid("pend-1")))!.stripeCustomerId).toBe("cus_first");
    });

    // ── The scheduled balance charge (issue #1254) ──────────────────────────────
    // The job's reads and claims, on both adapters: the attempt table's foreign key lives only in
    // Postgres, so the double has to refuse a missing booking itself (parity audit S3-13).
    describe("the scheduled balance charge (issue #1254)", () => {
      const RELEASE = "2026-06-10T12:00:00.000Z";
      const booked = (id: string, over: Partial<Reservation> = {}): Reservation =>
        reservation({
          id: rid(id),
          eventId: asId<"EventId">(`evt-${id}`),
          source: "muster",
          status: "booked",
          balanceReleaseAt: RELEASE,
          ...over,
        });

      it("AC1: listBalancesDue returns booked rows whose due date has come and whose release has not, by due date then id", async () => {
        await repo.saveReservation(booked("due-late", { balanceDueAt: "2026-06-01T10:00:00.000Z" }));
        await repo.saveReservation(booked("due-now", { balanceDueAt: NOW }));
        await repo.saveReservation(booked("due-b", { balanceDueAt: "2026-05-30T09:00:00.000Z" }));
        await repo.saveReservation(booked("due-a", { balanceDueAt: "2026-05-30T09:00:00.000Z" }));
        await repo.saveReservation(booked("future", { balanceDueAt: "2026-06-01T12:00:01.000Z" }));
        await repo.saveReservation(
          booked("released", { balanceDueAt: "2026-05-20T12:00:00.000Z", balanceReleaseAt: NOW }),
        );
        await repo.saveReservation(
          booked("cancelled", { balanceDueAt: "2026-05-30T09:00:00.000Z", status: "cancelled" }),
        );
        await repo.saveReservation(
          booked("pending", { balanceDueAt: "2026-05-30T09:00:00.000Z", status: "pending", eventId: null }),
        );
        const { balanceReleaseAt: _r, ...noBalance } = booked("paid-whole");
        await repo.saveReservation(noBalance);

        const due = await repo.listBalancesDue(NOW);
        expect(due.map((r) => String(r.id))).toEqual(["due-a", "due-b", "due-late", "due-now"]);
      });

      it("AC7: claimBalanceAttempt is true once per attempt, and a second claim of it is false", async () => {
        await repo.saveReservation(booked("r1", { balanceDueAt: NOW }));
        expect(await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 0, at: NOW })).toBe(true);
        expect(await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 0, at: NOW })).toBe(false);
        expect(await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 1, at: NOW })).toBe(true);
        expect(await repo.listBalanceAttempts(rid("r1"))).toEqual([
          { reservationId: rid("r1"), attempt: 0, attemptedAt: NOW },
          { reservationId: rid("r1"), attempt: 1, attemptedAt: NOW },
        ]);
      });

      it("AC7: finishBalanceAttempt records the outcome; releaseBalanceAttempt gives the claim back", async () => {
        await repo.saveReservation(booked("r1", { balanceDueAt: NOW }));
        await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 1, at: NOW });
        await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 0, at: NOW });
        await repo.finishBalanceAttempt({
          reservationId: rid("r1"),
          attempt: 0,
          outcome: "declined",
          declineCode: "card_declined",
        });
        await repo.finishBalanceAttempt({ reservationId: rid("r1"), attempt: 1, outcome: "needs_approval" });
        await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 2, at: NOW });
        await repo.releaseBalanceAttempt({ reservationId: rid("r1"), attempt: 2 });

        // Ordered by attempt, whatever order they were claimed in.
        expect(await repo.listBalanceAttempts(rid("r1"))).toEqual([
          { reservationId: rid("r1"), attempt: 0, attemptedAt: NOW, outcome: "declined", declineCode: "card_declined" },
          { reservationId: rid("r1"), attempt: 1, attemptedAt: NOW, outcome: "needs_approval" },
        ]);
        expect(await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 2, at: NOW })).toBe(true);
      });

      it("AC7: a claim for a reservation that does not exist is refused", async () => {
        await expect(
          repo.claimBalanceAttempt({ reservationId: rid("ghost"), attempt: 0, at: NOW }),
        ).rejects.toThrow();
      });

      // The purchases list's Owed column reads every booking's last failure in one pass (issue #1142).
      it("issue #1142 AC6: listAllBalanceAttempts returns every attempt, ordered by reservation then attempt", async () => {
        await repo.saveReservation(booked("r-a", { balanceDueAt: NOW }));
        await repo.saveReservation(booked("r-b", { balanceDueAt: NOW }));
        await repo.claimBalanceAttempt({ reservationId: rid("r-b"), attempt: 1, at: NOW });
        await repo.claimBalanceAttempt({ reservationId: rid("r-a"), attempt: 0, at: NOW });
        await repo.claimBalanceAttempt({ reservationId: rid("r-b"), attempt: 0, at: NOW });
        await repo.finishBalanceAttempt({
          reservationId: rid("r-b"),
          attempt: 0,
          outcome: "declined",
          declineCode: "card_declined",
        });
        await repo.finishBalanceAttempt({ reservationId: rid("r-b"), attempt: 1, outcome: "needs_approval" });

        expect(await repo.listAllBalanceAttempts()).toEqual([
          { reservationId: rid("r-a"), attempt: 0, attemptedAt: NOW },
          { reservationId: rid("r-b"), attempt: 0, attemptedAt: NOW, outcome: "declined", declineCode: "card_declined" },
          { reservationId: rid("r-b"), attempt: 1, attemptedAt: NOW, outcome: "needs_approval" },
        ]);
      });

      it("AC1: saveBalancePaymentIntentId stores the balance intent and appends it to the row's intents once", async () => {
        await repo.saveReservation(booked("r1", { balanceDueAt: NOW, paymentIntentIds: ["pi_dep"] }));
        await repo.saveBalancePaymentIntentId(rid("r1"), "pi_bal");
        await repo.saveBalancePaymentIntentId(rid("r1"), "pi_bal");

        const got = (await repo.getReservation(rid("r1")))!;
        expect(got.balancePaymentIntentId).toBe("pi_bal");
        expect(got.paymentIntentIds).toEqual(["pi_dep", "pi_bal"]);
        expect(String((await repo.getReservationByPaymentIntentId("pi_bal"))!.id)).toBe("r1");
      });

      it("AC1: a second saveBalancePaymentIntentId overwrites the first", async () => {
        await repo.saveReservation(booked("r1", { balanceDueAt: NOW, paymentIntentIds: ["pi_dep"] }));
        await repo.saveBalancePaymentIntentId(rid("r1"), "pi_bal");
        await repo.saveBalancePaymentIntentId(rid("r1"), "pi_bal_2");

        const got = (await repo.getReservation(rid("r1")))!;
        expect(got.balancePaymentIntentId).toBe("pi_bal_2");
        expect(got.paymentIntentIds).toEqual(["pi_dep", "pi_bal", "pi_bal_2"]);
      });

      it("AC1: a whole-row save neither sets nor clears the balance intent", async () => {
        await repo.saveReservation(booked("r1", { balanceDueAt: NOW, balancePaymentIntentId: "pi_forged" }));
        expect((await repo.getReservation(rid("r1")))!.balancePaymentIntentId).toBeUndefined();

        await repo.saveBalancePaymentIntentId(rid("r1"), "pi_bal");
        const { balancePaymentIntentId: _b, ...withoutIt } = (await repo.getReservation(rid("r1")))!;
        await repo.saveReservation({ ...withoutIt, customerName: "Renamed" });
        expect((await repo.getReservation(rid("r1")))!.balancePaymentIntentId).toBe("pi_bal");
      });

      // DEC-202: a claim whose run died before finishing is taken over once it is older than an hour.
      // The adapter is handed `staleBefore` (the core's `now` minus the reclaim age) and reclaims only
      // an unfinished row claimed strictly before it.
      describe("reclaiming an unfinished attempt (DEC-202)", () => {
        /** `NOW` minus one hour: what the core passes as `staleBefore` for a run at `NOW`. */
        const STALE_BEFORE = "2026-06-01T11:00:00.000Z";
        const OLD = "2026-06-01T10:30:00.000Z";

        it("AC7: an unfinished claim not older than staleBefore is not reclaimed", async () => {
          await repo.saveReservation(booked("r1", { balanceDueAt: NOW }));
          const fresh = "2026-06-01T11:30:00.000Z";
          await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 0, at: fresh, staleBefore: fresh });
          // Exactly at staleBefore is not before it.
          await repo.claimBalanceAttempt({
            reservationId: rid("r1"),
            attempt: 1,
            at: STALE_BEFORE,
            staleBefore: STALE_BEFORE,
          });

          expect(
            await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 0, at: NOW, staleBefore: STALE_BEFORE }),
          ).toBe(false);
          expect(
            await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 1, at: NOW, staleBefore: STALE_BEFORE }),
          ).toBe(false);
          expect(await repo.listBalanceAttempts(rid("r1"))).toEqual([
            { reservationId: rid("r1"), attempt: 0, attemptedAt: fresh },
            { reservationId: rid("r1"), attempt: 1, attemptedAt: STALE_BEFORE },
          ]);
        });

        it("AC7: an unfinished claim older than staleBefore is reclaimed exactly once, its attempted_at reset", async () => {
          await repo.saveReservation(booked("r1", { balanceDueAt: NOW }));
          await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 0, at: OLD, staleBefore: OLD });

          const reclaim = () =>
            repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt: 0, at: NOW, staleBefore: STALE_BEFORE });
          // Two reclaimers at the same moment: one winner.
          const both = await Promise.all([reclaim(), reclaim()]);
          expect([...both].sort()).toEqual([false, true]);
          // The reset row is fresh now, so a third reclaimer at the same moment loses too.
          expect(await reclaim()).toBe(false);

          expect(await repo.listBalanceAttempts(rid("r1"))).toEqual([
            { reservationId: rid("r1"), attempt: 0, attemptedAt: NOW },
          ]);
        });

        it("AC7: a finished claim is never reclaimed, whatever its outcome and however old", async () => {
          await repo.saveReservation(booked("r1", { balanceDueAt: NOW }));
          for (const attempt of [0, 1, 2]) {
            await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt, at: OLD, staleBefore: OLD });
          }
          await repo.finishBalanceAttempt({ reservationId: rid("r1"), attempt: 0, outcome: "succeeded" });
          await repo.finishBalanceAttempt({
            reservationId: rid("r1"),
            attempt: 1,
            outcome: "declined",
            declineCode: "card_declined",
          });
          await repo.finishBalanceAttempt({ reservationId: rid("r1"), attempt: 2, outcome: "needs_approval" });

          for (const attempt of [0, 1, 2]) {
            expect(
              await repo.claimBalanceAttempt({ reservationId: rid("r1"), attempt, at: NOW, staleBefore: NOW }),
            ).toBe(false);
          }
          expect(await repo.listBalanceAttempts(rid("r1"))).toEqual([
            { reservationId: rid("r1"), attempt: 0, attemptedAt: OLD, outcome: "succeeded" },
            { reservationId: rid("r1"), attempt: 1, attemptedAt: OLD, outcome: "declined", declineCode: "card_declined" },
            { reservationId: rid("r1"), attempt: 2, attemptedAt: OLD, outcome: "needs_approval" },
          ]);
        });
      });
    });

    // ── The reconciler's list and its mark (issue #1236) ────────────────────────────────
    // The list's rule is tested here and only here; the job's tests check that it uses the list.
    describe("the reconciler's checkouts to check (issue #1236)", () => {
      const at = (ms: number) => new Date(Date.parse(SINCE) + ms).toISOString();
      const ids = async () => (await repo.listCheckoutsToCheck(SINCE)).map((r) => String(r.id));

      it("AC1: listCheckoutsToCheck returns timed-out public checkouts with a payment started, oldest reserved first", async () => {
        await repo.saveReservation(pendingRow({ id: rid("old"), reservedAt: at(-45 * 60_000), paymentIntentIds: ["pi_a"] }));
        await repo.saveReservation(pendingRow({ id: rid("edge"), reservedAt: SINCE, paymentIntentIds: ["pi_b"] }));
        await repo.saveReservation(
          pendingRow({ id: rid("oldest"), reservedAt: at(-90 * 60_000), paymentIntentIds: ["pi_c", "pi_d"] }),
        );
        // Still inside its window by one millisecond.
        await repo.saveReservation(pendingRow({ id: rid("live"), reservedAt: at(1), paymentIntentIds: ["pi_e"] }));
        // An operator's pending row has no payment window and never times out (DEC-163).
        await repo.saveReservation(
          pendingRow({ id: rid("admin"), source: "admin", reservedAt: at(-60 * 60_000), paymentIntentIds: ["pi_f"] }),
        );
        // No payment started.
        await repo.saveReservation(pendingRow({ id: rid("empty-ids"), reservedAt: at(-60 * 60_000), paymentIntentIds: [] }));
        await repo.saveReservation(pendingRow({ id: rid("no-ids"), reservedAt: at(-60 * 60_000) }));
        // No `reservedAt` at all: off the list, though `isLivePending` alone would call it timed out.
        const { reservedAt: _gone, ...unreserved } = pendingRow({ id: rid("no-reserved-at"), paymentIntentIds: ["pi_g"] });
        await repo.saveReservation(unreserved);
        await repo.saveReservation(
          pendingRow({ id: rid("cancelled"), status: "cancelled", reservedAt: at(-60 * 60_000), paymentIntentIds: ["pi_h"] }),
        );

        expect(await ids()).toEqual(["oldest", "old", "edge"]);
      });

      it("AC4: listCheckoutsToCheck leaves out a booked row, however old, with its payment ids", async () => {
        await repo.saveReservation(
          pendingRow({
            id: rid("booked"),
            status: "booked",
            eventId: asId<"EventId">("evt-booked"),
            reservedAt: at(-60 * 60_000),
            paymentIntentIds: ["pi_paid"],
          }),
        );
        await repo.saveReservation(pendingRow({ id: rid("open"), reservedAt: at(-60 * 60_000), paymentIntentIds: ["pi_open"] }));

        expect(await ids()).toEqual(["open"]);
      });

      it("AC1: markPaymentChecked records when, and takes the checkout off the list", async () => {
        await repo.saveReservation(pendingRow({ id: rid("a"), reservedAt: at(-60 * 60_000), paymentIntentIds: ["pi_a"] }));
        await repo.saveReservation(pendingRow({ id: rid("b"), reservedAt: at(-30 * 60_000), paymentIntentIds: ["pi_b"] }));

        await repo.markPaymentChecked(rid("a"), NOW);

        expect((await repo.getReservation(rid("a")))!.paymentCheckedAt).toBe(NOW);
        expect((await repo.getReservation(rid("b")))!.paymentCheckedAt).toBeUndefined();
        expect(await ids()).toEqual(["b"]);
      });

      it("AC1: markPaymentChecked writes only while the column is empty", async () => {
        await repo.saveReservation(pendingRow({ id: rid("a"), reservedAt: at(-60 * 60_000), paymentIntentIds: ["pi_a"] }));

        await repo.markPaymentChecked(rid("a"), NOW);
        await repo.markPaymentChecked(rid("a"), "2026-06-01T13:00:00.000Z");

        expect((await repo.getReservation(rid("a")))!.paymentCheckedAt).toBe(NOW);
      });
    });

    // ── checkout_attempts — the count the screen actually claims to show (15.9, issue #977) ──
    // `/admin/abandonment` has always said "Card form counts payment attempts" while deriving that
    // number from `paymentIntentIds.length`. 15.8 made the two disagree: a retry that reuses its
    // intent appends no id. The row counts attempts itself now, and the counter is owned by
    // `recordCheckoutAttempt` alone — no whole-row write may move it.
    it("recordCheckoutAttempt: counts every attempt, including one that minted no new intent (15.9)", async () => {
      await repo.saveReservation(firstAttempt());
      await repo.recordCheckoutAttempt({ ...firstAttempt(), updatedAt: NOW }, "pi_paid");
      await repo.recordCheckoutAttempt({ ...firstAttempt(), updatedAt: NOW }, null);
      const got = (await repo.getReservation(rid("pend-1")))!;
      // Two attempts, one new id. That gap IS the defect this task exists for — before it, the
      // screen read the array's length and reported `2×` for these two calls only by accident of
      // the first one minting.
      expect(got.checkoutAttempts).toBe(2);
      expect(got.paymentIntentIds).toEqual(["pi_declined", "pi_paid"]);
    });

    it("recordCheckoutAttempt: a BOOKED row still counts the attempt (15.9)", async () => {
      // Same reasoning as the unconditional id append two cases up: a customer whose submit landed
      // after a rival took the hull still submitted. Guarding this behind `status = 'pending'`
      // would silently drop exactly the attempts the residual race (§2.8.7) produces — and 15.11
      // keys a Stripe idempotency key on this ordinal, where a skipped increment is a collision.
      await repo.saveReservation({ ...firstAttempt(), status: "booked", eventId: asId<"EventId">("evt-booked") });
      await repo.recordCheckoutAttempt({ ...firstAttempt(), updatedAt: NOW }, "pi_late");
      expect((await repo.getReservation(rid("pend-1")))!.checkoutAttempts).toBe(1);
    });

    it("a whole-row save does not rewind the attempt counter (15.9)", async () => {
      // The reason this column is NOT in `RESERVATION_COLUMNS`. Every other column there is
      // caller-owned; this one is monotonic and database-owned. In the list, any caller holding a
      // stale copy — an admin edit, a cancel — resets the count to whatever it read, and a Stripe
      // idempotency key built on it in 15.11 would then be reused against a live intent.
      await repo.saveReservation(firstAttempt());
      await repo.recordCheckoutAttempt({ ...firstAttempt(), updatedAt: NOW }, "pi_paid");
      await repo.recordCheckoutAttempt({ ...firstAttempt(), updatedAt: NOW }, null);
      // The ORIGINAL in-hand row, which never knew about either attempt.
      await repo.saveReservation(firstAttempt());
      expect((await repo.getReservation(rid("pend-1")))!.checkoutAttempts).toBe(2);
    });

    it("a row that has recorded no attempt reads 0, not absent (15.9)", async () => {
      // The screen renders `—` for zero and would render it for `undefined` too, so this is not
      // about the page — it is about the two adapters agreeing. Postgres cannot return `undefined`
      // from a `not null default 0` column, so an in-memory double that does is a disagreement the
      // page happens not to expose, which is exactly the kind DEC-020 exists to catch.
      await repo.saveReservation(pendingRow({ id: rid("pend-never-tried") }));
      expect((await repo.getReservation(rid("pend-never-tried")))!.checkoutAttempts).toBe(0);
    });

    it("recordCheckoutAttempt: a BOOKED row takes the payment id and NOTHING else (the 14.6 concurrent-confirm guard)", async () => {
      // The race this guard exists for: the retry's read lands before a concurrent confirm commits
      // and its write after. A full-row write would revert a just-booked, PAID row to `pending`
      // with a null Event — an orphaned booking. The append is the one part safe to run on it.
      await repo.saveReservation({
        ...firstAttempt(),
        status: "booked",
        eventId: asId<"EventId">("evt-booked"),
      });
      await repo.recordCheckoutAttempt(
        pendingRow({ ...firstAttempt(), customerName: "Nobody", partySize: 99, invoice: INVOICE_2, updatedAt: NOW }),
        "pi_late",
      );
      const got = (await repo.getReservation(rid("pend-1")))!;
      expect(got.status).toBe("booked");
      expect(String(got.eventId)).toBe("evt-booked");
      expect(got.customerName).toBe("Hooper");
      expect(got.partySize).toBe(4);
      expect(got.invoice).toEqual(INVOICE_1);
      expect(got.updatedAt).toBe("2026-06-01T11:58:00.000Z");
      // …but findable by the late id, which is the whole reason the append is unconditional.
      expect(got.paymentIntentIds).toEqual(["pi_declined", "pi_late"]);
    });

    // ── claimConfirmationSend — one winner, not one reader (15.3, issue #971) ──
    // The send gates on a CLAIM rather than on a fresh `booked` outcome, because three paths
    // reach confirm — the webhook, `/book/success`, and §2.8.9's reconciler — and none can know
    // from its own control flow whether a customer has been told. A read-then-send would let the
    // webhook and the success page, which race on every ordinary booking, both send.
    it("claimConfirmationSend: the first caller wins, every later one loses", async () => {
      await repo.saveReservation(pendingRow({ status: "booked" }));

      expect(await repo.claimConfirmationSend(rid("pend-1"), "2026-06-01T12:00:00.000Z")).toBe(true);
      expect((await repo.getReservation(rid("pend-1")))!.confirmationSentAt).toBe(
        "2026-06-01T12:00:00.000Z",
      );

      // The whole point: a second caller must be told it did NOT win, so it does not send. And
      // the recorded instant is the first one — the question is when they were told.
      expect(await repo.claimConfirmationSend(rid("pend-1"), "2026-06-01T18:00:00.000Z")).toBe(false);
      expect((await repo.getReservation(rid("pend-1")))!.confirmationSentAt).toBe(
        "2026-06-01T12:00:00.000Z",
      );
    });

    it("claimConfirmationSend: exactly one of two concurrent claims wins", async () => {
      // The race this exists for, run as a race. Postgres decides it with `where … is null` in a
      // single statement; the double is single-threaded, so it cannot interleave. Both must agree
      // that precisely one caller may send.
      await repo.saveReservation(pendingRow({ status: "booked" }));
      const [a, b] = await Promise.all([
        repo.claimConfirmationSend(rid("pend-1"), "2026-06-01T12:00:00.000Z"),
        repo.claimConfirmationSend(rid("pend-1"), "2026-06-01T12:00:00.000Z"),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
    });

    it("releaseConfirmationSend: gives the claim back so a retry can send", async () => {
      // Without this a send that threw would be recorded as delivered forever — the defect this
      // task fixes, wearing better clothes.
      await repo.saveReservation(pendingRow({ status: "booked" }));
      expect(await repo.claimConfirmationSend(rid("pend-1"), NOW)).toBe(true);

      await repo.releaseConfirmationSend(rid("pend-1"));
      expect((await repo.getReservation(rid("pend-1")))!.confirmationSentAt).toBeUndefined();
      expect(await repo.claimConfirmationSend(rid("pend-1"), NOW)).toBe(true);
    });

    it("claimConfirmationSend: an unknown id loses rather than throwing", async () => {
      // A confirmation for a row that is gone is nothing to do, not a crash — a throw here would
      // 500 a webhook over a booking that no longer exists.
      expect(await repo.claimConfirmationSend(rid("pend-nope"), NOW)).toBe(false);
      await expect(repo.releaseConfirmationSend(rid("pend-nope"))).resolves.toBeUndefined();
    });

    it("reservations: confirmationSentAt round-trips, and is absent on a row that predates it", async () => {
      await repo.saveReservation(
        pendingRow({ id: rid("pend-told"), confirmationSentAt: "2026-06-01T12:00:00.000Z" }),
      );
      expect((await repo.getReservation(rid("pend-told")))!.confirmationSentAt).toBe(
        "2026-06-01T12:00:00.000Z",
      );
      // Absent means "we cannot prove they were told", which the claim treats as claimable — the
      // migration deliberately does not backfill.
      await repo.saveReservation(pendingRow({ id: rid("pend-untold") }));
      expect((await repo.getReservation(rid("pend-untold")))!.confirmationSentAt).toBeUndefined();
    });

    // ── The confirmation retry's marks and its list (issue #1239) ───────────────────────────
    // "Writes only while the column is empty" and "which rows are retried" are owned here; the
    // confirm and the tick's retry only check that they use them.
    describe("the confirmation retry (issue #1239)", () => {
      const LATER = "2026-06-01T12:15:00.000Z";
      const booked = (id: string, over: Partial<Reservation> = {}): Reservation =>
        pendingRow({ id: rid(id), status: "booked", eventId: asId<"EventId">(`evt-${id}`), ...over });
      const failedAt = async (id: string) => (await repo.getReservation(rid(id)))!.confirmationFailedAt;
      const toRetry = async () => (await repo.listConfirmationsToRetry()).map((r) => String(r.id)).sort();

      it("AC2: markConfirmationFailed records when the confirmation first failed", async () => {
        await repo.saveReservation(booked("ben"));

        await repo.markConfirmationFailed(rid("ben"), NOW);

        expect(await failedAt("ben")).toBe(NOW);
      });

      it("AC2: markConfirmationFailed writes only while the column is empty", async () => {
        await repo.saveReservation(booked("ben"));

        await repo.markConfirmationFailed(rid("ben"), NOW);
        await repo.markConfirmationFailed(rid("ben"), LATER);

        expect(await failedAt("ben")).toBe(NOW);
      });

      it("AC2: clearConfirmationFailed empties it", async () => {
        await repo.saveReservation(booked("ben"));
        await repo.markConfirmationFailed(rid("ben"), NOW);
        expect(await failedAt("ben")).toBe(NOW);

        await repo.clearConfirmationFailed(rid("ben"));

        expect(await failedAt("ben")).toBeUndefined();
      });

      it("AC2: a whole-row saveReservation does not write the failure time", async () => {
        await repo.saveReservation(booked("ben", { confirmationFailedAt: NOW }));

        expect(await failedAt("ben")).toBeUndefined();
      });

      it("AC2: a whole-row saveReservation of a copy without it does not clear the failure time", async () => {
        await repo.saveReservation(booked("ben"));
        await repo.markConfirmationFailed(rid("ben"), NOW);

        // The copy a caller read before the failure, saved back whole.
        await repo.saveReservation(booked("ben", { customerName: "Ben Ortiz" }));

        expect(await failedAt("ben")).toBe(NOW);
      });

      it("AC6: listConfirmationsToRetry returns a booked row with a failure time and no confirmationSentAt", async () => {
        await repo.saveReservation(booked("ben"));
        await repo.markConfirmationFailed(rid("ben"), NOW);

        const rows = await repo.listConfirmationsToRetry();

        expect(rows.map((r) => String(r.id))).toEqual(["ben"]);
        expect(rows[0]!.confirmationFailedAt).toBe(NOW);
      });

      it("AC6: listConfirmationsToRetry leaves out a cancelled row with a failure time", async () => {
        await repo.saveReservation(booked("ben"));
        await repo.markConfirmationFailed(rid("ben"), NOW);
        await repo.saveReservation(
          booked("cancelled", { status: "cancelled", cancelledBy: "customer", updatedAt: NOW }),
        );
        await repo.markConfirmationFailed(rid("cancelled"), NOW);

        expect(await toRetry()).toEqual(["ben"]);
      });

      it("AC6: listConfirmationsToRetry leaves out a booked row with a failure time that has a confirmationSentAt", async () => {
        await repo.saveReservation(booked("ben"));
        await repo.markConfirmationFailed(rid("ben"), NOW);
        await repo.saveReservation(booked("told", { confirmationSentAt: LATER }));
        await repo.markConfirmationFailed(rid("told"), NOW);

        expect(await toRetry()).toEqual(["ben"]);
      });

      it("AC6: listConfirmationsToRetry leaves out a booked row with no failure time", async () => {
        await repo.saveReservation(booked("ben"));
        await repo.markConfirmationFailed(rid("ben"), NOW);
        await repo.saveReservation(booked("never-failed"));

        expect(await toRetry()).toEqual(["ben"]);
      });
    });

    it("savePendingIfHullFree: writes the row on a free hull-day — pending, no Event (§2.8.2)", async () => {
      const res = await repo.savePendingIfHullFree(pendingRow(), SINCE);
      expect(res.result).toBe("won");
      const got = (await repo.getReservation(rid("pend-1")))!;
      expect(got.status).toBe("pending");
      expect(got.eventId).toBeNull();
      expect(await repo.listEvents()).toHaveLength(0); // nothing materialized
    });

    it("AC8: savePendingIfHullFree writes the balance dates the row was priced with (issue #1250)", async () => {
      const res = await repo.savePendingIfHullFree(
        pendingRow({ balanceDueAt: "2026-06-01T18:00:00.000Z", balanceReleaseAt: "2026-06-10T18:00:00.000Z" }),
        SINCE,
      );
      expect(res.result).toBe("won");
      const got = (await repo.getReservation(rid("pend-1")))!;
      expect(got.balanceDueAt).toBe("2026-06-01T18:00:00.000Z");
      expect(got.balanceReleaseAt).toBe("2026-06-10T18:00:00.000Z");
    });

    it("savePendingIfHullFree: LOSES against a live pending row measured by the RIVAL's hold minutes (criterion 4, DEC-161)", async () => {
      // 13:30 with 120 hold minutes occupies the hull to 15:30. Measured by its 100-minute trip it
      // would free the boat at 15:10 and a 15:15 sale would go through — the SPEC's worked case.
      await repo.saveReservation(pendingRow({ id: rid("pend-rival"), time: "13:30", holdMinutes: 120, tripMinutes: 100 }));
      const res = await repo.savePendingIfHullFree(pendingRow({ id: rid("pend-ask"), time: "15:15" }), SINCE);
      expect(res.result).toBe("lost");
      expect(await repo.getReservation(rid("pend-ask"))).toBeNull();
    });

    it("savePendingIfHullFree: WINS when the rival's hold minutes end before the asking time", async () => {
      await repo.saveReservation(pendingRow({ id: rid("pend-rival"), time: "13:30", holdMinutes: 100 })); // to 15:10
      const res = await repo.savePendingIfHullFree(pendingRow({ id: rid("pend-ask"), time: "15:15" }), SINCE);
      expect(res.result).toBe("won");
    });

    it("savePendingIfHullFree: LOSES against a scheduled trip on the hull, either source", async () => {
      await repo.saveEvent(event({ id: asId<"EventId">("evt-xola-14"), source: "xola", time: "14:00" }));
      const res = await repo.savePendingIfHullFree(pendingRow({ time: "14:00" }), SINCE);
      expect(res.result).toBe("lost");
    });

    it("savePendingIfHullFree: a LAPSED pending row does not block (§2.8.1 — computed, never stored)", async () => {
      await repo.saveReservation(pendingRow({ id: rid("pend-old"), reservedAt: "2026-06-01T11:00:00.000Z" }));
      const res = await repo.savePendingIfHullFree(pendingRow({ id: rid("pend-ask") }), SINCE);
      expect(res.result).toBe("won");
    });

    it("savePendingIfHullFree: an admin-source pending row never lapses (DEC-163)", async () => {
      await repo.saveReservation(
        pendingRow({ id: rid("pend-admin"), source: "admin", reservedAt: "2026-01-01T00:00:00.000Z" }),
      );
      const res = await repo.savePendingIfHullFree(pendingRow({ id: rid("pend-ask") }), SINCE);
      expect(res.result).toBe("lost");
    });

    it("savePendingIfHullFree: the same holder token's own live row does not block a retry; two tokenless rows do", async () => {
      await repo.saveReservation(pendingRow({ id: rid("pend-mine"), holderToken: "tok-A" }));
      const retry = await repo.savePendingIfHullFree(pendingRow({ id: rid("pend-retry"), holderToken: "tok-A" }), SINCE);
      expect(retry.result).toBe("won");
      const stranger = await repo.savePendingIfHullFree(pendingRow({ id: rid("pend-other"), holderToken: "tok-B" }), SINCE);
      expect(stranger.result).toBe("lost");
    });

    it("savePendingIfHullFree: two tokenless rows never match each other", async () => {
      await repo.saveReservation(pendingRow({ id: rid("pend-anon-1") }));
      const res = await repo.savePendingIfHullFree(pendingRow({ id: rid("pend-anon-2") }), SINCE);
      expect(res.result).toBe("lost");
    });

    it("savePendingIfHullFree: a TOKENLESS asker still loses to a TOKENED rival (the exemption is not a hole)", async () => {
      // The asymmetric pair, and the one the SQL got wrong: exempting "my own row" was written as
      // `not (holder_token is not null and holder_token = $6)`, which evaluates to NULL — and so
      // drops the rival from the overlap check — whenever $6 is NULL. A client that refuses
      // cookies has no token by design, so this is the ordinary path, not an edge: the tokenless
      // buyer was handed a boat another buyer was already at checkout for.
      await repo.saveReservation(pendingRow({ id: rid("pend-tokened"), holderToken: "tok-A" }));
      const res = await repo.savePendingIfHullFree(pendingRow({ id: rid("pend-anon") }), SINCE);
      expect(res.result).toBe("lost");
    });

    it("savePendingIfHullFree: exactly one of two concurrent overlapping writes wins", async () => {
      const [a, b] = await Promise.all([
        repo.savePendingIfHullFree(pendingRow({ id: rid("pend-a"), time: "13:30" }), SINCE),
        repo.savePendingIfHullFree(pendingRow({ id: rid("pend-b"), time: "14:00" }), SINCE),
      ]);
      expect([a.result, b.result].filter((x) => x === "won")).toHaveLength(1);
    });

    // ── bookPendingIfHullFree — confirm flips the pending row (14.5, SPEC §2.8.6) ──────────
    // The row checkout wrote (§2.8.2) BECOMES the booking: same id, `status` → `booked`,
    // `eventId` → the Event this call materializes at the slot identity. One critical section
    // under the hull-day lock: the hull must be free of every other scheduled trip and of every
    // OTHER live pending row — the row being flipped is exempt by its id, and the customer's own
    // earlier attempts by its holder token (§2.8.5), never by a payment id — then the Event is
    // materialized (or a cancelled one resurrected) and the whole-boat mutex claimed. Idempotent:
    // a row already `booked` reports `already`. A lapsed own row still confirms when the boat is
    // free (§2.8.7's last row). `lost` never writes.
    const SLOT_ID = eventIdForSlot(VESSEL, "2026-07-01", "14:00");
    const slotEvent = (over: Partial<Event> = {}): Event =>
      event({ id: SLOT_ID, source: "muster", ...over });
    const PATCH = { updatedAt: NOW };
    /** Seed a pending row directly — no hull check, that is the write's job — then confirm it. */
    async function confirm(row: Reservation, ev: Event = slotEvent()) {
      await repo.saveReservation(row);
      return repo.bookPendingIfHullFree(row.id, ev, PATCH, SINCE);
    }

    it("bookPendingIfHullFree: flips the pending row to booked and materializes its Event — one row, not two", async () => {
      const res = await confirm(pendingRow({ paymentIntentIds: ["pi_1"], holderToken: "tok-1" }));
      expect(res.result).toBe("won");
      if (res.result !== "won") return;
      expect(String(res.eventId)).toBe(String(SLOT_ID));
      expect(res.reservation).toMatchObject({ id: "pend-1", status: "booked", eventId: SLOT_ID });
      const stored = (await repo.getReservation(rid("pend-1")))!;
      expect(stored.status).toBe("booked");
      expect(String(stored.eventId)).toBe(String(SLOT_ID));
      expect(stored.updatedAt).toBe(NOW);
      // Everything checkout froze survives the flip.
      expect(stored).toMatchObject({
        paymentIntentIds: ["pi_1"],
        holderToken: "tok-1",
        holdMinutes: 120,
        tripMinutes: 100,
        reservedAt: NOW,
      });
      expect(await repo.getEvent(SLOT_ID)).not.toBeNull(); // materialized
      expect(await repo.listAllReservations()).toHaveLength(1); // flipped, not inserted beside
      expect(await repo.listReservationsForEvent(SLOT_ID)).toHaveLength(1);
    });

    it("bookPendingIfHullFree: the confirm patch lands — customerId and extrasCents are written at confirm", async () => {
      await repo.saveCustomer({
        id: asId<"CustomerId">("cust-conf"),
        displayCode: "C-CONF01",
        name: "Hooper",
        phoneE164: "+12165550199",
        createdAt: NOW,
        active: true,
      });
      await repo.saveReservation(pendingRow());
      const res = await repo.bookPendingIfHullFree(
        rid("pend-1"),
        slotEvent(),
        { updatedAt: NOW, customerId: asId<"CustomerId">("cust-conf"), extrasCents: 6000 },
        SINCE,
      );
      expect(res.result).toBe("won");
      const stored = (await repo.getReservation(rid("pend-1")))!;
      expect(String(stored.customerId)).toBe("cust-conf");
      expect(stored.extrasCents).toBe(6000);
    });

    it("AC11: bookPendingIfHullFree writes the saved card from the confirm patch (issue #1250)", async () => {
      await repo.saveReservation(pendingRow());
      const res = await repo.bookPendingIfHullFree(
        rid("pend-1"),
        slotEvent(),
        { updatedAt: NOW, stripePaymentMethodId: "pm_card_1" },
        SINCE,
      );
      expect(res.result).toBe("won");
      if (res.result !== "won") return;
      expect(res.reservation.stripePaymentMethodId).toBe("pm_card_1");
      expect((await repo.getReservation(rid("pend-1")))!.stripePaymentMethodId).toBe("pm_card_1");
    });

    it("bookPendingIfHullFree: LOSES when a Xola trip already holds the hull (#615) — the row stays pending", async () => {
      await repo.saveEvent(event({ id: asId<"EventId">("evt-xola-hull"), source: "xola", time: "14:00" }));
      const res = await confirm(pendingRow());
      expect(res.result).toBe("lost");
      expect((await repo.getReservation(rid("pend-1")))!.status).toBe("pending");
      expect(await repo.getEvent(SLOT_ID)).toBeNull(); // losing materializes nothing
    });

    it("bookPendingIfHullFree: LOSES on an OVERLAPPING time, not just the same one (#691)", async () => {
      // 13:00 + 100min runs to 14:40, over a 14:00 departure — a different slot identity.
      await repo.saveEvent(
        event({ id: asId<"EventId">("evt-overlap"), source: "muster", time: "13:00", durationMinutes: 100 }),
      );
      expect((await confirm(pendingRow())).result).toBe("lost");
    });

    it("bookPendingIfHullFree: an untimed existing trip is measured at the STANDING length, not the new booking's", async () => {
      // 13:00, no duration ⇒ 100 minutes ⇒ busy to 14:40, over the 14:00 slot — even for a SHORT
      // new booking. `busyIntervalsFor` measures an untimed row at XOLA_TRIP_MINUTES and the
      // write-side predicate must agree, or read and write disagree about the same boat.
      await repo.saveEvent(event({ id: asId<"EventId">("evt-untimed"), source: "xola", time: "13:00" }));
      const res = await confirm(pendingRow({ tripMinutes: 30 }), slotEvent({ durationMinutes: 30 }));
      expect(res.result).toBe("lost");
    });

    it("bookPendingIfHullFree: WINS when the other trip ends exactly as this one starts", async () => {
      // Half-open intervals — back-to-back departures are the operator's actual schedule.
      await repo.saveEvent(
        event({ id: asId<"EventId">("evt-abuts"), source: "muster", time: "12:20", durationMinutes: 100 }),
      );
      expect((await confirm(pendingRow())).result).toBe("won");
    });

    it("bookPendingIfHullFree: a CANCELLED trip on the hull does not block", async () => {
      await repo.saveEvent(
        event({ id: asId<"EventId">("evt-cancelled"), source: "xola", time: "14:00", status: "cancelled" }),
      );
      expect((await confirm(pendingRow())).result).toBe("won");
    });

    it("bookPendingIfHullFree: a CANCELLED reservation on the slot does not block the next confirm", async () => {
      // The customer-cancels-then-someone-else-books path, on the reservation side only (the
      // event stays live). Both adapters filter the mutex on `status='booked'`.
      expect((await confirm(pendingRow({ id: rid("pend-gone") }))).result).toBe("won");
      const gone = (await repo.getReservation(rid("pend-gone")))!;
      await repo.saveReservation({ ...gone, status: "cancelled" });
      expect((await confirm(pendingRow({ id: rid("pend-next") }))).result).toBe("won");
    });

    it("bookPendingIfHullFree: idempotent — confirming a booked row again reports `already`, one row, one Event", async () => {
      expect((await confirm(pendingRow())).result).toBe("won");
      const again = await repo.bookPendingIfHullFree(rid("pend-1"), slotEvent(), PATCH, SINCE);
      expect(again.result).toBe("already");
      if (again.result === "already") {
        expect(again.reservation).toMatchObject({ id: "pend-1", status: "booked" });
      }
      expect(await repo.listReservationsForEvent(SLOT_ID)).toHaveLength(1);
      expect(await repo.listEvents()).toHaveLength(1);
    });

    it("bookPendingIfHullFree: a DIFFERENT pending row loses on an already-claimed slot", async () => {
      expect((await confirm(pendingRow({ id: rid("pend-a") }))).result).toBe("won");
      expect((await confirm(pendingRow({ id: rid("pend-b") }))).result).toBe("lost");
      const active = (await repo.listReservationsForEvent(SLOT_ID)).filter((r) => r.status === "booked");
      expect(active).toHaveLength(1);
      expect((await repo.getReservation(rid("pend-b")))!.status).toBe("pending");
    });

    it("bookPendingIfHullFree: exactly one of two concurrent confirms on one slot wins (one Event, one claim)", async () => {
      // Both rows LAPSED, so neither counts the other as a live pending rival and the race is
      // decided by the materialize-and-claim section alone — the case the lock exists for.
      const lapsed = "2026-06-01T11:00:00.000Z";
      await repo.saveReservation(pendingRow({ id: rid("pend-a"), reservedAt: lapsed, customerName: "A" }));
      await repo.saveReservation(pendingRow({ id: rid("pend-b"), reservedAt: lapsed, customerName: "B" }));
      const [a, b] = await Promise.all([
        repo.bookPendingIfHullFree(rid("pend-a"), slotEvent(), PATCH, SINCE),
        repo.bookPendingIfHullFree(rid("pend-b"), slotEvent(), PATCH, SINCE),
      ]);
      expect([a.result, b.result].filter((x) => x === "won")).toHaveLength(1);
      expect(await repo.getEvent(SLOT_ID)).not.toBeNull();
      const active = (await repo.listReservationsForEvent(SLOT_ID)).filter((r) => r.status === "booked");
      expect(active).toHaveLength(1); // no double-sold boat
    });

    it("bookPendingIfHullFree: claims a PRE-EXISTING override event at the slot, reconciling eventId", async () => {
      await repo.saveEvent(event({ id: asId<"EventId">("override-1"), source: "muster", price: 55500 }));
      const res = await confirm(pendingRow());
      expect(res.result).toBe("won");
      if (res.result === "won") expect(String(res.eventId)).toBe("override-1");
      expect(await repo.getEvent(SLOT_ID)).toBeNull(); // no duplicate materialized
      expect(String((await repo.getReservation(rid("pend-1")))!.eventId)).toBe("override-1");
    });

    it("bookPendingIfHullFree: LOSES against a RIVAL's live pending row (§2.8.3 — pending occupies)", async () => {
      await repo.saveReservation(pendingRow({ id: rid("pend-rival"), time: "13:30", holdMinutes: 120 }));
      expect((await confirm(pendingRow())).result).toBe("lost");
    });

    it("bookPendingIfHullFree: the row being flipped is not its own rival — exempt by id, whatever keys it carries", async () => {
      // The 14.4 bridge exempted the confirming customer's row by payment-intent id, and the
      // NULL-key form of that clause exempted every rival that had one. No key does that now:
      // the row this call names is out of the check because it is the row this call names.
      const own = await confirm(pendingRow({ paymentIntentIds: ["pi_mine"], holderToken: "tok-A" }));
      expect(own.result).toBe("won");
    });

    it("bookPendingIfHullFree: the customer's own earlier attempt — same holder token — is not a rival", async () => {
      // A declined card retried from the same session left an earlier live row on this slot
      // (14.4; 14.6 collapses the retry onto one row). Its token proves possession (§2.8.5), so
      // it must not refuse the attempt that paid — the same rule the pending write applies.
      await repo.saveReservation(
        pendingRow({ id: rid("pend-first-try"), holderToken: "tok-A", paymentIntentIds: ["pi_declined"] }),
      );
      const res = await confirm(pendingRow({ holderToken: "tok-A", paymentIntentIds: ["pi_paid"] }));
      expect(res.result).toBe("won");
    });

    it("bookPendingIfHullFree: a TOKENLESS own row is exempt by id alone — every tokened rival still counts", async () => {
      await repo.saveReservation(pendingRow({ id: rid("pend-rival"), time: "13:30", holderToken: "tok-B" }));
      expect((await confirm(pendingRow())).result).toBe("lost");
    });

    it("bookPendingIfHullFree: a rival's LAPSED pending row does not block", async () => {
      await repo.saveReservation(pendingRow({ id: rid("pend-old"), reservedAt: "2026-06-01T11:00:00.000Z" }));
      expect((await confirm(pendingRow())).result).toBe("won");
    });

    it("bookPendingIfHullFree: a LAPSED own row still confirms when the boat is free (§2.8.7 — nobody lost anything)", async () => {
      const res = await confirm(pendingRow({ reservedAt: "2026-06-01T11:00:00.000Z" }));
      expect(res.result).toBe("won");
      expect((await repo.getReservation(rid("pend-1")))!.status).toBe("booked");
    });

    it("bookPendingIfHullFree: a missing row, or a row that is not pending, is `lost` and writes nothing", async () => {
      expect((await repo.bookPendingIfHullFree(rid("pend-nope"), slotEvent(), PATCH, SINCE)).result).toBe("lost");
      expect(await repo.getEvent(SLOT_ID)).toBeNull();
      await repo.saveReservation(pendingRow({ status: "cancelled" }));
      expect((await repo.bookPendingIfHullFree(rid("pend-1"), slotEvent(), PATCH, SINCE)).result).toBe("lost");
      expect((await repo.getReservation(rid("pend-1")))!.status).toBe("cancelled");
      expect(await repo.getEvent(SLOT_ID)).toBeNull();
    });

    /** The operator's phone booking, unpaid: `admin`, and no `reservedAt` — it has no window. */
    const adminPendingRow = (over: Partial<Reservation> = {}): Reservation => {
      const row = pendingRow({ source: "admin", ...over });
      delete row.reservedAt;
      return row;
    };

    it("bookPendingIfHullFree: an operator's booking becomes `muster` in the write that books it (16.1)", async () => {
      // `admin` means "the operator booked it and it is awaiting payment" — the thing that exempts
      // it from lapse (DEC-163). Once paid it is an ordinary booking, and every reader that asks
      // "is this a Muster booking" — the mutex below, availability, cancel — must see it as one.
      // Who sold it is kept on the trail's `booked` row, not here.
      const res = await confirm(adminPendingRow());
      expect(res.result).toBe("won");
      if (res.result !== "won") return;
      expect(res.reservation.source).toBe("muster");
      expect((await repo.getReservation(rid("pend-1")))!).toMatchObject({ source: "muster", status: "booked" });
    });

    it("bookPendingIfHullFree: a paid operator booking holds the whole-boat mutex like any other", async () => {
      // The oversell case the flip exists for: the mutex is `source='muster'`-scoped, so a paid row
      // left as `admin` would be invisible to it and a second buyer could book the same boat.
      expect((await confirm(adminPendingRow())).result).toBe("won");
      const rival = pendingRow({ id: rid("pend-rival"), holderToken: "tok-rival" });
      expect((await confirm(rival)).result).toBe("lost");
    });

    it("bookPendingIfHullFree: a customer's row is still `muster` after the flip — only `admin` changes", async () => {
      const res = await confirm(pendingRow());
      expect(res.result === "won" && res.reservation.source).toBe("muster");
    });

    // ── A paid trip holds its boat for its hold minutes (issue #1238) ─────────────────────
    // The example: a 100-minute trip with 120 hold minutes. A trip record at 13:30 holds the boat
    // until 15:30, so 15:15 is inside its turnaround and 15:30 is the first free start.
    /** The Muster trip record a booking at this time materializes (the candidate). */
    const slotAt = (time: string, over: Partial<Event> = {}): Event =>
      event({ id: eventIdForSlot(VESSEL, "2026-07-01", time), source: "muster", time, ...over });
    /** A scheduled trip record another booking already holds the hull with. */
    const rivalTrip = (time: string, over: Partial<Event> = {}): Event =>
      event({ id: asId<"EventId">(`evt-rival-${time.replace(":", "")}`), source: "muster", time, ...over });
    async function saveBookedRival(trip: Event): Promise<void> {
      await repo.saveEvent(trip);
      await repo.saveReservation(
        reservation({ id: rid(`resv-${String(trip.id)}`), eventId: trip.id, source: "muster", status: "booked" }),
      );
    }
    /** Ann's payment window ran out before her payment landed. */
    const LAPSED = "2026-06-01T11:00:00.000Z";

    it("AC1: events: holdMinutes round-trips beside durationMinutes, and stays omitted when absent", async () => {
      await repo.saveEvent(event({ source: "muster", durationMinutes: 100 }));
      expect("holdMinutes" in (await repo.getEvent(EVENT))!).toBe(false); // omitted, not undefined
      const held = event({ source: "muster", durationMinutes: 100, holdMinutes: 120 });
      await repo.saveEvent(held);
      expect(await repo.getEvent(EVENT)).toEqual(held);
    });

    it("AC1: bookPendingIfHullFree materializes the Event with the candidate's holdMinutes", async () => {
      const res = await confirm(pendingRow(), slotEvent({ durationMinutes: 100, holdMinutes: 120 }));
      expect(res.result).toBe("won");
      const got = (await repo.getEvent(SLOT_ID))!;
      expect(got.holdMinutes).toBe(120);
      expect(got.durationMinutes).toBe(100);
    });

    it("AC1: a reused cancelled Muster event takes the NEW candidate's holdMinutes", async () => {
      await repo.saveEvent(slotEvent({ status: "cancelled", durationMinutes: 90, holdMinutes: 90 }));
      const res = await confirm(pendingRow(), slotEvent({ durationMinutes: 100, holdMinutes: 120 }));
      expect(res.result).toBe("won");
      expect((await repo.getEvent(SLOT_ID))?.holdMinutes).toBe(120);
    });

    it("AC1: a reused cancelled Muster event has no holdMinutes when the candidate has none", async () => {
      await repo.saveEvent(slotEvent({ status: "cancelled", durationMinutes: 90, holdMinutes: 90 }));
      const res = await confirm(pendingRow(), slotEvent({ durationMinutes: 100 }));
      expect(res.result).toBe("won");
      const got = (await repo.getEvent(SLOT_ID))!;
      expect(got.status).toBe("scheduled");
      expect(got.holdMinutes).toBeUndefined();
    });

    it("AC4: savePendingIfHullFree refuses 15:15 inside a scheduled 13:30 trip's hold minutes", async () => {
      await saveBookedRival(rivalTrip("13:30", { durationMinutes: 100, holdMinutes: 120 }));
      const res = await repo.savePendingIfHullFree(pendingRow({ time: "15:15" }), SINCE);
      expect(res.result).toBe("lost");
      expect(await repo.getReservation(rid("pend-1"))).toBeNull();
    });

    it("AC4: savePendingIfHullFree writes 15:30, where that trip's hold minutes end", async () => {
      await saveBookedRival(rivalTrip("13:30", { durationMinutes: 100, holdMinutes: 120 }));
      const res = await repo.savePendingIfHullFree(pendingRow({ time: "15:30" }), SINCE);
      expect(res.result).toBe("won");
    });

    it("AC6: savePendingIfHullFree measures a trip record with no hold minutes by its trip time — 15:15 is written", async () => {
      await saveBookedRival(rivalTrip("13:30", { durationMinutes: 100 }));
      const res = await repo.savePendingIfHullFree(pendingRow({ time: "15:15" }), SINCE);
      expect(res.result).toBe("won");
    });

    it("AC5: bookPendingIfHullFree measures the booking by its OWN hold minutes — a late 13:30 loses to a 15:15 trip", async () => {
      await saveBookedRival(rivalTrip("15:15", { durationMinutes: 100, holdMinutes: 120 }));
      const res = await confirm(
        pendingRow({ time: "13:30", reservedAt: LAPSED }),
        slotAt("13:30", { durationMinutes: 100, holdMinutes: 120 }),
      );
      expect(res.result).toBe("lost");
      expect((await repo.getReservation(rid("pend-1")))!.status).toBe("pending");
      expect(await repo.getEvent(slotAt("13:30").id)).toBeNull();
    });

    it("AC5: bookPendingIfHullFree — a late 13:30 loses to a rival's live pending row at 15:15", async () => {
      await repo.saveReservation(pendingRow({ id: rid("pend-rival"), time: "15:15", holdMinutes: 120 }));
      const res = await confirm(
        pendingRow({ time: "13:30", reservedAt: LAPSED }),
        slotAt("13:30", { durationMinutes: 100, holdMinutes: 120 }),
      );
      expect(res.result).toBe("lost");
      expect((await repo.getReservation(rid("pend-1")))!.status).toBe("pending");
      expect(await repo.getEvent(slotAt("13:30").id)).toBeNull();
    });

    it("AC5: bookPendingIfHullFree — a late 13:30 wins when the rival starts at 15:30", async () => {
      await saveBookedRival(rivalTrip("15:30", { durationMinutes: 100, holdMinutes: 120 }));
      const res = await confirm(
        pendingRow({ time: "13:30", reservedAt: LAPSED }),
        slotAt("13:30", { durationMinutes: 100, holdMinutes: 120 }),
      );
      expect(res.result).toBe("won");
    });

    it("AC5: bookPendingIfHullFree measures the RIVAL by its hold minutes — a 15:15 loses to a 13:30 trip", async () => {
      await saveBookedRival(rivalTrip("13:30", { durationMinutes: 100, holdMinutes: 120 }));
      const res = await confirm(
        pendingRow({ time: "15:15" }),
        slotAt("15:15", { durationMinutes: 100, holdMinutes: 120 }),
      );
      expect(res.result).toBe("lost");
    });

    // ── cancelPendingIfUnpaid — the operator ends an unpaid phone booking (16.1) ──────────
    // DEC-163: an operator's booking never lapses, so only a person ends it. A GUARDED write, not
    // `saveReservation`: the customer may pay while the operator is pressing cancel, and a
    // whole-row upsert from the operator's stale read would overwrite a just-booked, paid row
    // with a cancelled pending one — money taken, booking gone, Event still scheduled.
    const CANCEL_AT = "2026-06-30T09:00:00.000Z";

    it("cancelPendingIfUnpaid: cancels a pending row and records who and when — and frees the hull", async () => {
      await repo.saveReservation(adminPendingRow());
      expect(await repo.cancelPendingIfUnpaid(rid("pend-1"), "operator", CANCEL_AT)).toBe(true);
      expect((await repo.getReservation(rid("pend-1")))!).toMatchObject({
        status: "cancelled",
        cancelledBy: "operator",
        updatedAt: CANCEL_AT,
        source: "admin",
      });
      // The boat is sellable again: a cancelled row occupies nothing.
      const next = pendingRow({ id: rid("pend-next"), holderToken: "tok-next" });
      expect((await repo.savePendingIfHullFree(next, SINCE)).result).toBe("won");
    });

    it("cancelPendingIfUnpaid: refuses a row the customer has just PAID — and leaves it booked", async () => {
      // The race: the confirm flips the row between the operator's read and this write.
      expect((await confirm(adminPendingRow())).result).toBe("won");
      expect(await repo.cancelPendingIfUnpaid(rid("pend-1"), "operator", CANCEL_AT)).toBe(false);
      const stored = (await repo.getReservation(rid("pend-1")))!;
      expect(stored.status).toBe("booked");
      expect(stored.cancelledBy).toBeUndefined();
    });

    it("cancelPendingIfUnpaid: false for a missing row, and for one already cancelled", async () => {
      expect(await repo.cancelPendingIfUnpaid(rid("pend-nope"), "operator", CANCEL_AT)).toBe(false);
      await repo.saveReservation(adminPendingRow({ status: "cancelled", cancelledBy: "operator" }));
      expect(await repo.cancelPendingIfUnpaid(rid("pend-1"), "operator", CANCEL_AT)).toBe(false);
    });

    // ── cancelBookingAndRelease — a PAID booking and its boat, one save (issue #1228) ─────────
    // The same guarded shape as `cancelPendingIfUnpaid`, for `booked`. Two presses that both read
    // `booked` (a customer's double tap, or the customer and the operator at once) must not both
    // own the cancel: the owner is the one that goes on to refund, so two owners meant two refund
    // attempts and a false "refund failed" from the loser.
    //
    // Both adapters must agree, because the two express it differently — Postgres in a transaction
    // under the hull-day advisory lock, in-memory as a straight-line check — and a divergence means
    // a cancel releases a paying customer's boat on exactly one of them.
    const CANCEL_EVENT = asId<"EventId">("evt-cancel-1");
    const LATER = "2026-06-30T09:05:00.000Z";
    const cancelEvent = (over: Partial<Event> = {}): Event => ({
      id: CANCEL_EVENT,
      vesselId: asId<"VesselId">("v-1"),
      date: "2026-08-20",
      time: "17:00",
      capacity: 12,
      status: "scheduled",
      source: "muster",
      ...over,
    });
    const bookedRow = (over: Partial<Reservation> = {}): Reservation => ({
      id: rid("resv-ann"),
      eventId: CANCEL_EVENT,
      source: "muster",
      customerName: "Ann",
      partySize: 4,
      status: "booked",
      ...over,
    });

    it("AC1: cancels a booked row with who and when, and cancels its Event, in one write", async () => {
      await repo.saveEvent(cancelEvent());
      await repo.saveReservation(bookedRow());

      expect(await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "customer", CANCEL_AT)).toEqual({
        cancelled: true,
        released: true,
      });

      expect((await repo.getReservation(rid("resv-ann")))!).toMatchObject({
        status: "cancelled",
        cancelledBy: "customer",
        updatedAt: CANCEL_AT,
      });
      expect((await repo.getEvent(CANCEL_EVENT))?.status).toBe("cancelled");
    });

    it("AC3: the second of two presses changes nothing — the first press's answer stands", async () => {
      await repo.saveEvent(cancelEvent());
      await repo.saveReservation(bookedRow());
      await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "customer", CANCEL_AT);

      expect(await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "operator", LATER)).toEqual({
        cancelled: false,
        released: false,
      });

      expect((await repo.getReservation(rid("resv-ann")))!).toMatchObject({
        status: "cancelled",
        cancelledBy: "customer",
        updatedAt: CANCEL_AT,
      });
    });

    it("AC3: a row already cancelled frees nothing, even with its Event still scheduled — the write is not a repair", async () => {
      await repo.saveEvent(cancelEvent());
      await repo.saveReservation(bookedRow({ status: "cancelled", cancelledBy: "customer", updatedAt: CANCEL_AT }));

      expect(await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "operator", LATER)).toEqual({
        cancelled: false,
        released: false,
      });

      expect((await repo.getEvent(CANCEL_EVENT))?.status).toBe("scheduled");
      expect((await repo.getReservation(rid("resv-ann")))!).toMatchObject({
        cancelledBy: "customer",
        updatedAt: CANCEL_AT,
      });
    });

    it("AC4: a second booked claim keeps the Event scheduled, and this reservation still cancels", async () => {
      await repo.saveEvent(cancelEvent());
      await repo.saveReservation(bookedRow());
      await repo.saveReservation(bookedRow({ id: rid("resv-ben"), customerName: "Ben" }));

      expect(await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "operator", CANCEL_AT)).toEqual({
        cancelled: true,
        released: false,
      });

      expect((await repo.getReservation(rid("resv-ann")))!).toMatchObject({
        status: "cancelled",
        cancelledBy: "operator",
        updatedAt: CANCEL_AT,
      });
      expect((await repo.getReservation(rid("resv-ben")))?.status).toBe("booked");
      expect((await repo.getEvent(CANCEL_EVENT))?.status).toBe("scheduled");
    });

    it("AC4: a booked row whose Event row is missing still cancels, and releases nothing", async () => {
      await repo.saveReservation(bookedRow());

      expect(await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "operator", CANCEL_AT)).toEqual({
        cancelled: true,
        released: false,
      });

      expect((await repo.getReservation(rid("resv-ann")))!).toMatchObject({
        status: "cancelled",
        cancelledBy: "operator",
        updatedAt: CANCEL_AT,
      });
      expect(await repo.getEvent(CANCEL_EVENT)).toBeNull();
    });

    it.each([
      ["already cancelled", { status: "cancelled" }],
      ["not Muster's", { source: "xola" }],
    ] as [string, Partial<Event>][])(
      "AC4: an Event that is %s does not roll the cancel back, or the caller reads a lost press and no refund follows",
      async (_label, over) => {
        await repo.saveEvent(cancelEvent(over));
        await repo.saveReservation(bookedRow());
        const before = await repo.getEvent(CANCEL_EVENT);

        expect(await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "operator", CANCEL_AT)).toEqual({
          cancelled: true,
          released: false,
        });

        expect((await repo.getReservation(rid("resv-ann")))!).toMatchObject({
          status: "cancelled",
          cancelledBy: "operator",
          updatedAt: CANCEL_AT,
        });
        expect(await repo.getEvent(CANCEL_EVENT)).toEqual(before);
      },
    );

    it("AC5: nothing for a missing reservation — its Event stays scheduled, and a stale link never throws", async () => {
      await repo.saveEvent(cancelEvent());

      expect(await repo.cancelBookingAndRelease(rid("resv-nope"), CANCEL_EVENT, "customer", CANCEL_AT)).toEqual({
        cancelled: false,
        released: false,
      });
      expect((await repo.getEvent(CANCEL_EVENT))?.status).toBe("scheduled");

      expect(
        await repo.cancelBookingAndRelease(rid("resv-nope"), asId<"EventId">("evt-nope"), "customer", CANCEL_AT),
      ).toEqual({ cancelled: false, released: false });
    });

    it("AC5: nothing for a pending row, which stays pending", async () => {
      await repo.saveEvent(cancelEvent());
      await repo.saveReservation(pendingRow());

      expect(await repo.cancelBookingAndRelease(rid("pend-1"), CANCEL_EVENT, "customer", CANCEL_AT)).toEqual({
        cancelled: false,
        released: false,
      });

      expect((await repo.getReservation(rid("pend-1")))?.status).toBe("pending");
      expect((await repo.getEvent(CANCEL_EVENT))?.status).toBe("scheduled");
    });

    // ── Checkout holds — acquire / lifecycle (12.1, DEC-109) ───────────────────
    /**
     * Save the parent rows the reservations-era foreign keys require (DEC-131). Postgres now
     * enforces `offerings.location_id` and the reservations-era keys; the
     * in-memory double enforces nothing, so these saves are inert there. Pure fixture setup —
     * no test's assertions change, they just stop writing children into thin air.
     */
    const saveCatalogParents = async (): Promise<void> => {
      await repo.saveVessel(vessel());
      await repo.saveLocation({
        id: asId<"LocationId">("loc-1"),
        name: "Dock",
        pickupDescription: "Meet at the dock",
        routeDescription: "Up the river",
      });
      await repo.saveOffering({
        id: asId<"OfferingId">("off-1"),
        tenantId: TENANT,
        name: "Sunset Cruise",
        status: "live",
        vesselIds: [VESSEL],
        locationId: asId<"LocationId">("loc-1"),
        schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["14:00"] },
        basePriceCents: 49900,
        priceVariations: [],
        extraGuestPriceCents: 5000,
      });
    };

    // ── Refund records (issue #1278) ──────────────────────────────────────────
    // The record is the lock: one unfinished record per booking, the sold-out reason excepted.
    // Postgres holds that as a partial unique index and the double as a check, so both must agree.
    const RR_RESV = rid("resv-refunded");
    const RR_T0 = "2026-11-20T12:00:00.000Z";
    const rrId = (s: string) => asId<"RefundRecordId">(s);
    const newRecord = (over: Partial<NewRefundRecord> = {}): NewRefundRecord => ({
      id: rrId("rr-1"),
      reservationId: RR_RESV,
      reason: "operator_refund",
      actorKind: "admin",
      actorId: "crew-admin-1",
      askedCents: 59400,
      expectedRefundedCents: 0,
      createdAt: RR_T0,
      ...over,
    });
    const leg = (over: Partial<RefundLeg> = {}): RefundLeg => ({
      paymentIntentId: "pi_full",
      paymentId: asId<"PaymentId">("pay-rr-1"),
      cents: 59400,
      refundedTotalCents: 59400,
      ...over,
    });
    const rrPayment = (over: Partial<Payment> = {}): Payment => ({
      id: asId<"PaymentId">("pay-rr-1"),
      reservationId: RR_RESV,
      method: "stripe",
      kind: "full",
      amountCents: 64400,
      taxCents: 4000,
      currency: "usd",
      status: "succeeded",
      stripePaymentIntentId: "pi_full",
      createdAt: "2026-11-01T10:00:00.000Z",
      ...over,
    });
    const seedRefunded = async (): Promise<void> => {
      await repo.saveReservation(reservation({ id: RR_RESV, source: "muster" }));
    };
    const finishWhole = async (id: string, at = RR_T0): Promise<void> => {
      await repo.finishRefundRecord({ id: rrId(id), state: "whole", movedCents: 59400, at });
    };

    describe("refund records (issue #1278)", () => {
      it("AC10: createRefundRecord inserts an unfinished record — nothing moved, no legs, claimed when written", async () => {
        await seedRefunded();

        expect(await repo.createRefundRecord(newRecord())).toEqual({ created: true });

        const stored = await repo.getRefundRecord(rrId("rr-1"));
        expect(stored).toMatchObject({
          id: "rr-1",
          reservationId: RR_RESV,
          reason: "operator_refund",
          actorKind: "admin",
          actorId: "crew-admin-1",
          askedCents: 59400,
          expectedRefundedCents: 0,
          movedCents: 0,
          state: "unfinished",
          createdAt: RR_T0,
          claimedAt: RR_T0,
          legs: [],
        });
        expect(stored?.finishedAt).toBeUndefined();
        expect(stored?.noticeClaimedAt).toBeUndefined();
        expect(await repo.listUnfinishedRefundRecords()).toMatchObject([{ id: "rr-1" }]);
      });

      it("AC10: getRefundRecord is null for an id never written", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());

        expect(await repo.getRefundRecord(rrId("rr-1"))).not.toBeNull();
        expect(await repo.getRefundRecord(rrId("rr-nope"))).toBeNull();
      });

      it("AC10: a second unfinished record on the same booking is refused, and nothing is written", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());

        expect(await repo.createRefundRecord(newRecord({ id: rrId("rr-2"), askedCents: 100 }))).toEqual({
          created: false,
        });

        expect(await repo.getRefundRecord(rrId("rr-2"))).toBeNull();
        expect(await repo.listRefundRecordsFor(RR_RESV)).toMatchObject([{ id: "rr-1" }]);
      });

      it("AC10: a finished record does not block the next one", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await finishWhole("rr-1");

        expect(await repo.createRefundRecord(newRecord({ id: rrId("rr-2"), createdAt: "2026-11-20T13:00:00.000Z" }))).toEqual({
          created: true,
        });
      });

      it("AC10: an unfinished record on one booking does not block another booking", async () => {
        await seedRefunded();
        await repo.saveReservation(reservation({ id: rid("resv-other-refund"), source: "muster" }));
        await repo.createRefundRecord(newRecord());

        expect(
          await repo.createRefundRecord(newRecord({ id: rrId("rr-2"), reservationId: rid("resv-other-refund") })),
        ).toEqual({ created: true });
      });

      it("AC10: a sold-out record is outside the limit — it neither blocks nor is blocked", async () => {
        await seedRefunded();
        const soldOut = newRecord({ id: rrId("rr_sold_out_pi_x"), reason: "sold_out", actorKind: "engine" });
        delete soldOut.actorId;

        expect(await repo.createRefundRecord(soldOut)).toEqual({ created: true });
        expect(await repo.createRefundRecord(newRecord())).toEqual({ created: true });
        expect(
          await repo.createRefundRecord({ ...soldOut, id: rrId("rr_sold_out_pi_y") }),
        ).toEqual({ created: true });
      });

      it("AC5: an id that already exists is refused, even once its record is finished", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await finishWhole("rr-1");

        expect(await repo.createRefundRecord(newRecord({ askedCents: 100 }))).toEqual({ created: false });
        expect(await repo.getRefundRecord(rrId("rr-1"))).toMatchObject({ askedCents: 59400, state: "whole" });
      });

      it("AC5: a record given its legs is inserted with them in the same write", async () => {
        await seedRefunded();
        const soldOutLeg: RefundLeg = { paymentIntentId: "pi_lost", cents: 53625 };

        await repo.createRefundRecord(
          newRecord({ id: rrId("rr_sold_out_pi_lost"), reason: "sold_out", actorKind: "engine", legs: [soldOutLeg] }),
        );

        const stored = await repo.getRefundRecord(rrId("rr_sold_out_pi_lost"));
        expect(stored?.legs).toEqual([soldOutLeg]);
      });

      it("AC22: saveRefundLegs saves the planned legs, and the first write wins", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        const first = [
          leg({ paymentIntentId: "pi_balance", paymentId: asId<"PaymentId">("pay-b"), cents: 20000, refundedTotalCents: 20000 }),
          leg({ paymentIntentId: "pi_deposit", paymentId: asId<"PaymentId">("pay-d"), cents: 39400, refundedTotalCents: 39400 }),
        ];

        await repo.saveRefundLegs(rrId("rr-1"), first);
        await repo.saveRefundLegs(rrId("rr-1"), [leg()]);

        expect((await repo.getRefundRecord(rrId("rr-1")))?.legs).toEqual(first);
      });

      it("AC12: finishRefundLeg writes a leg's outcome and its refund id, and nothing else on the record", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await repo.saveRefundLegs(rrId("rr-1"), [
          leg({ paymentIntentId: "pi_balance", cents: 20000, refundedTotalCents: 20000 }),
          leg({ paymentIntentId: "pi_deposit", cents: 39400, refundedTotalCents: 39400 }),
        ]);

        await repo.finishRefundLeg({ recordId: rrId("rr-1"), paymentIntentId: "pi_balance", outcome: "moved", refundId: "re_1" });
        await repo.finishRefundLeg({ recordId: rrId("rr-1"), paymentIntentId: "pi_deposit", outcome: "refused" });

        const stored = await repo.getRefundRecord(rrId("rr-1"));
        expect(stored?.legs).toMatchObject([
          { paymentIntentId: "pi_balance", outcome: "moved", refundId: "re_1" },
          { paymentIntentId: "pi_deposit", outcome: "refused" },
        ]);
        expect(stored).toMatchObject({ state: "unfinished", movedCents: 0 });
      });

      it("AC8: finishRefundRecord writes the state, what moved, why it is short and when; an unfinished list leaves it out", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await repo.saveReservation(reservation({ id: rid("resv-other-refund"), source: "muster" }));
        await repo.createRefundRecord(newRecord({ id: rrId("rr-2"), reservationId: rid("resv-other-refund") }));

        await repo.finishRefundRecord({
          id: rrId("rr-1"),
          state: "short",
          movedCents: 20000,
          shortReason: "card_declined",
          at: "2026-11-20T12:01:00.000Z",
        });

        expect(await repo.getRefundRecord(rrId("rr-1"))).toMatchObject({
          state: "short",
          movedCents: 20000,
          shortReason: "card_declined",
          finishedAt: "2026-11-20T12:01:00.000Z",
        });
        expect((await repo.listUnfinishedRefundRecords()).map((r) => r.id)).toEqual(["rr-2"]);
      });

      it("AC12: listRefundRecordsFor is one booking's records, oldest first, with their legs", async () => {
        await seedRefunded();
        await repo.saveReservation(reservation({ id: rid("resv-other-refund"), source: "muster" }));
        await repo.createRefundRecord(newRecord({ id: rrId("rr-b"), createdAt: "2026-11-20T12:00:00.000Z" }));
        await repo.saveRefundLegs(rrId("rr-b"), [leg()]);
        await finishWhole("rr-b");
        await repo.createRefundRecord(newRecord({ id: rrId("rr-a"), createdAt: "2026-11-20T13:00:00.000Z" }));
        await repo.createRefundRecord(newRecord({ id: rrId("rr-other"), reservationId: rid("resv-other-refund") }));

        const records = await repo.listRefundRecordsFor(RR_RESV);

        expect(records.map((r) => r.id)).toEqual(["rr-b", "rr-a"]);
        expect(records[0]?.legs).toEqual([leg()]);
      });

      // ── The takeover (AC13) — `claimBalanceAttempt`'s shape (DEC-202) ─────────
      it("AC13: claimRefundRecord takes a record claimed strictly before staleBefore, and resets its claim", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        const later = "2026-11-20T12:06:00.000Z";

        expect(await repo.claimRefundRecord({ id: rrId("rr-1"), at: later, staleBefore: "2026-11-20T12:00:00.001Z" })).toBe(true);

        expect((await repo.getRefundRecord(rrId("rr-1")))?.claimedAt).toBe(later);
      });

      it("AC13: a record claimed exactly at staleBefore is not taken", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());

        expect(await repo.claimRefundRecord({ id: rrId("rr-1"), at: "2026-11-20T12:05:00.000Z", staleBefore: RR_T0 })).toBe(false);
        expect((await repo.getRefundRecord(rrId("rr-1")))?.claimedAt).toBe(RR_T0);
        // The other side of the same boundary.
        expect(
          await repo.claimRefundRecord({ id: rrId("rr-1"), at: "2026-11-20T12:05:00.001Z", staleBefore: "2026-11-20T12:00:00.001Z" }),
        ).toBe(true);
      });

      it("AC13: two claims at the same moment — exactly one takes the record, and the age runs from the last claim", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        const claim = { id: rrId("rr-1"), at: "2026-11-20T12:06:00.000Z", staleBefore: "2026-11-20T12:01:00.000Z" };

        const both = await Promise.all([repo.claimRefundRecord(claim), repo.claimRefundRecord(claim)]);

        expect(both.filter(Boolean)).toHaveLength(1);
        // Claimed at 12:06: a staleBefore of 12:05 no longer reaches it, though the record is from 12:00.
        expect(
          await repo.claimRefundRecord({ id: rrId("rr-1"), at: "2026-11-20T12:10:00.000Z", staleBefore: "2026-11-20T12:05:00.000Z" }),
        ).toBe(false);
      });

      it("AC13: a finished record is never claimed, and an unknown id is false", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await finishWhole("rr-1");
        const stale = { at: "2026-11-21T12:00:00.000Z", staleBefore: "2026-11-21T11:00:00.000Z" };

        expect(await repo.claimRefundRecord({ id: rrId("rr-1"), ...stale })).toBe(false);
        expect(await repo.claimRefundRecord({ id: rrId("rr-nope"), ...stale })).toBe(false);
      });

      // ── The notice and the alerts (AC15, AC11) ──────────────────────────────
      it("AC15: claimRefundNotice is true once; markRefundNoticeSent records when it went", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        const at = "2026-11-20T12:00:05.000Z";

        expect(await repo.claimRefundNotice(rrId("rr-1"), at)).toBe(true);
        expect(await repo.claimRefundNotice(rrId("rr-1"), "2026-11-20T12:07:00.000Z")).toBe(false);
        expect(await repo.getRefundRecord(rrId("rr-1"))).toMatchObject({ noticeClaimedAt: at });
        expect((await repo.getRefundRecord(rrId("rr-1")))?.noticeSentAt).toBeUndefined();

        await repo.markRefundNoticeSent(rrId("rr-1"), "2026-11-20T12:00:06.000Z");
        expect(await repo.getRefundRecord(rrId("rr-1"))).toMatchObject({ noticeSentAt: "2026-11-20T12:00:06.000Z" });
      });

      it("AC11: claimRefundAlert is true once per kind per record", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await repo.saveReservation(reservation({ id: rid("resv-other-refund"), source: "muster" }));
        await repo.createRefundRecord(newRecord({ id: rrId("rr-2"), reservationId: rid("resv-other-refund") }));
        const at = "2026-11-20T12:00:05.000Z";

        expect(await repo.claimRefundAlert(rrId("rr-1"), "short", at)).toBe(true);
        expect(await repo.claimRefundAlert(rrId("rr-1"), "short", at)).toBe(false);
        expect(await repo.claimRefundAlert(rrId("rr-1"), "gave_up", at)).toBe(true);
        expect(await repo.claimRefundAlert(rrId("rr-1"), "notice_in_doubt", at)).toBe(true);
        expect(await repo.claimRefundAlert(rrId("rr-1"), "sold_out_unknown", at)).toBe(true);
        expect(await repo.claimRefundAlert(rrId("rr-1"), "gave_up", at)).toBe(false);
        expect(await repo.claimRefundAlert(rrId("rr-2"), "short", at)).toBe(true);
      });

      // ── A refund that failed at the bank (AC24) ─────────────────────────────
      const movedTwoLegs = async (): Promise<void> => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await repo.saveRefundLegs(rrId("rr-1"), [
          leg({ paymentIntentId: "pi_balance", cents: 20000, refundedTotalCents: 20000 }),
          leg({ paymentIntentId: "pi_deposit", cents: 39400, refundedTotalCents: 39400 }),
        ]);
        await repo.finishRefundLeg({ recordId: rrId("rr-1"), paymentIntentId: "pi_balance", outcome: "moved", refundId: "re_b" });
        await repo.finishRefundLeg({ recordId: rrId("rr-1"), paymentIntentId: "pi_deposit", outcome: "moved", refundId: "re_d" });
        await finishWhole("rr-1");
      };

      it("AC24: markRefundLegFailedLater marks a moved leg failed, and the record short by that leg's cents", async () => {
        await movedTwoLegs();
        const at = "2026-11-23T09:00:00.000Z";

        expect(await repo.markRefundLegFailedLater({ recordId: rrId("rr-1"), paymentIntentId: "pi_deposit", at })).toBe(true);

        const stored = await repo.getRefundRecord(rrId("rr-1"));
        expect(stored).toMatchObject({ state: "short", movedCents: 20000, shortReason: "failed_later" });
        expect(stored?.legs).toMatchObject([
          { paymentIntentId: "pi_balance", outcome: "moved" },
          { paymentIntentId: "pi_deposit", outcome: "failed_later", failedAt: at },
        ]);
      });

      it("AC24: a record already short keeps its shortReason when a moved leg fails later", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await repo.saveRefundLegs(rrId("rr-1"), [
          leg({ paymentIntentId: "pi_balance", cents: 20000, refundedTotalCents: 20000 }),
          leg({ paymentIntentId: "pi_deposit", cents: 39400, refundedTotalCents: 39400 }),
        ]);
        await repo.finishRefundLeg({ recordId: rrId("rr-1"), paymentIntentId: "pi_balance", outcome: "moved" });
        await repo.finishRefundLeg({ recordId: rrId("rr-1"), paymentIntentId: "pi_deposit", outcome: "refused" });
        await repo.finishRefundRecord({ id: rrId("rr-1"), state: "short", movedCents: 20000, shortReason: "card_declined", at: RR_T0 });

        expect(
          await repo.markRefundLegFailedLater({ recordId: rrId("rr-1"), paymentIntentId: "pi_balance", at: "2026-11-23T09:00:00.000Z" }),
        ).toBe(true);

        expect(await repo.getRefundRecord(rrId("rr-1"))).toMatchObject({
          state: "short",
          movedCents: 0,
          shortReason: "card_declined",
        });
      });

      it("AC24: true only the first time, and only for a moved leg — every other call writes nothing", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await repo.saveRefundLegs(rrId("rr-1"), [
          leg({ paymentIntentId: "pi_balance", cents: 20000, refundedTotalCents: 20000 }),
          leg({ paymentIntentId: "pi_deposit", cents: 39400, refundedTotalCents: 39400 }),
        ]);
        await repo.finishRefundLeg({ recordId: rrId("rr-1"), paymentIntentId: "pi_balance", outcome: "moved" });
        await repo.finishRefundLeg({ recordId: rrId("rr-1"), paymentIntentId: "pi_deposit", outcome: "refused" });
        await repo.finishRefundRecord({ id: rrId("rr-1"), state: "short", movedCents: 20000, shortReason: "card_declined", at: RR_T0 });
        const at = "2026-11-23T09:00:00.000Z";

        expect(await repo.markRefundLegFailedLater({ recordId: rrId("rr-1"), paymentIntentId: "pi_balance", at })).toBe(true);
        const after = await repo.getRefundRecord(rrId("rr-1"));

        expect(await repo.markRefundLegFailedLater({ recordId: rrId("rr-1"), paymentIntentId: "pi_balance", at })).toBe(false);
        expect(await repo.markRefundLegFailedLater({ recordId: rrId("rr-1"), paymentIntentId: "pi_deposit", at })).toBe(false);
        expect(await repo.markRefundLegFailedLater({ recordId: rrId("rr-1"), paymentIntentId: "pi_nope", at })).toBe(false);
        expect(await repo.markRefundLegFailedLater({ recordId: rrId("rr-nope"), paymentIntentId: "pi_balance", at })).toBe(false);
        expect(after).not.toBeNull();
        expect(await repo.getRefundRecord(rrId("rr-1"))).toEqual(after);
      });

      it("AC24: a leg with no outcome yet is not failed later", async () => {
        await seedRefunded();
        await repo.createRefundRecord(newRecord());
        await repo.saveRefundLegs(rrId("rr-1"), [leg()]);
        const before = await repo.getRefundRecord(rrId("rr-1"));

        expect(
          await repo.markRefundLegFailedLater({ recordId: rrId("rr-1"), paymentIntentId: "pi_full", at: "2026-11-23T09:00:00.000Z" }),
        ).toBe(false);
        expect(before).not.toBeNull();
        expect(await repo.getRefundRecord(rrId("rr-1"))).toEqual(before);
      });

      it("AC24: lowerPaymentRefunded lowers the total and moves the status with it, never below 0", async () => {
        // The status rule is written in each adapter, as `markPaymentRefunded`'s is; this is what
        // checks the two agree.
        await seedRefunded();
        await repo.savePayment(rrPayment());
        const id = asId<"PaymentId">("pay-rr-1");
        await repo.markPaymentRefunded(id, 64400);

        await repo.lowerPaymentRefunded(id, 20000);
        expect(await repo.getPayment(id)).toMatchObject({ refundedCents: 44400, status: "partially_refunded" });

        await repo.lowerPaymentRefunded(id, 44400);
        expect(await repo.getPayment(id)).toMatchObject({ refundedCents: 0, status: "succeeded" });

        await repo.markPaymentRefunded(id, 1000);
        await repo.lowerPaymentRefunded(id, 5000);
        expect(await repo.getPayment(id)).toMatchObject({ refundedCents: 0, status: "succeeded" });
        expect((await repo.getPayment(id))!.amountCents).toBe(64400);
      });

      it("AC24: lowerPaymentRefunded changes only a refunded or partly refunded row, and no-ops on an unknown id", async () => {
        await seedRefunded();
        await repo.savePayment(rrPayment());
        await repo.savePayment(rrPayment({ id: asId<"PaymentId">("pay-rr-disputed"), stripePaymentIntentId: "pi_disputed" }));
        await repo.markPaymentDisputed(asId<"PaymentId">("pay-rr-disputed"), "disputed");
        await repo.savePayment(rrPayment({ id: asId<"PaymentId">("pay-rr-refunded"), stripePaymentIntentId: "pi_refunded" }));
        await repo.markPaymentRefunded(asId<"PaymentId">("pay-rr-refunded"), 64400);
        const untouched = await repo.getPayment(asId<"PaymentId">("pay-rr-1"));
        const disputed = await repo.getPayment(asId<"PaymentId">("pay-rr-disputed"));

        await repo.lowerPaymentRefunded(asId<"PaymentId">("pay-rr-1"), 1000);
        await repo.lowerPaymentRefunded(asId<"PaymentId">("pay-rr-disputed"), 1000);
        await repo.lowerPaymentRefunded(asId<"PaymentId">("pay-rr-refunded"), 1000);
        await repo.lowerPaymentRefunded(asId<"PaymentId">("pay-nope"), 1000);

        expect(await repo.getPayment(asId<"PaymentId">("pay-rr-1"))).toEqual(untouched);
        expect(await repo.getPayment(asId<"PaymentId">("pay-rr-disputed"))).toEqual(disputed);
        expect(await repo.getPayment(asId<"PaymentId">("pay-rr-refunded"))).toMatchObject({
          refundedCents: 63400,
          status: "partially_refunded",
        });
      });

      // ── The cancel and the refund it owes, one write (AC1, AC30) ─────────────
      const owed = (over: Partial<NewRefundRecord> = {}): NewRefundRecord =>
        newRecord({
          id: rrId("rr-cancel"),
          reservationId: rid("resv-ann"),
          reason: "customer_cancel",
          actorKind: "customer",
          askedCents: 59400,
          createdAt: CANCEL_AT,
          ...over,
        });
      const withoutActorId = (r: NewRefundRecord): NewRefundRecord => {
        const { actorId: _a, ...rest } = r;
        return rest;
      };

      it("AC1: given the refund it owes, the write cancels, releases and inserts the record — unfinished", async () => {
        await repo.saveEvent(cancelEvent());
        await repo.saveReservation(bookedRow());

        expect(
          await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "customer", CANCEL_AT, withoutActorId(owed())),
        ).toMatchObject({ cancelled: true, released: true });

        expect((await repo.getReservation(rid("resv-ann")))?.status).toBe("cancelled");
        expect((await repo.getEvent(CANCEL_EVENT))?.status).toBe("cancelled");
        expect(await repo.getRefundRecord(rrId("rr-cancel"))).toMatchObject({
          reservationId: "resv-ann",
          reason: "customer_cancel",
          actorKind: "customer",
          askedCents: 59400,
          state: "unfinished",
          movedCents: 0,
          claimedAt: CANCEL_AT,
          legs: [],
        });
      });

      it("AC1: a press that cancels nothing inserts nothing — already cancelled is answered first, with no refusal", async () => {
        await repo.saveEvent(cancelEvent());
        await repo.saveReservation(bookedRow({ status: "cancelled", cancelledBy: "customer", updatedAt: CANCEL_AT }));

        const written = await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "operator", LATER, withoutActorId(owed()));

        expect(written).toEqual({ cancelled: false, released: false });
        expect(await repo.getRefundRecord(rrId("rr-cancel"))).toBeNull();
      });

      it("AC30: a booking with an unfinished record refuses the write — nothing cancelled, released or inserted", async () => {
        await repo.saveEvent(cancelEvent());
        await repo.saveReservation(bookedRow());
        await repo.createRefundRecord(newRecord({ id: rrId("rr-in-flight"), reservationId: rid("resv-ann") }));

        expect(
          await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "customer", CANCEL_AT, withoutActorId(owed())),
        ).toEqual({ cancelled: false, released: false, refused: "refund_unfinished" });

        expect((await repo.getReservation(rid("resv-ann")))?.status).toBe("booked");
        expect((await repo.getEvent(CANCEL_EVENT))?.status).toBe("scheduled");
        expect(await repo.getRefundRecord(rrId("rr-cancel"))).toBeNull();
      });

      it("AC30: an already-cancelled booking with an unfinished record still reads already cancelled, not refused", async () => {
        await repo.saveEvent(cancelEvent());
        await repo.saveReservation(bookedRow({ status: "cancelled", cancelledBy: "customer", updatedAt: CANCEL_AT }));
        await repo.createRefundRecord(newRecord({ id: rrId("rr-in-flight"), reservationId: rid("resv-ann") }));

        expect(
          await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "operator", LATER, withoutActorId(owed())),
        ).toEqual({ cancelled: false, released: false });
      });

      it("AC30: a write that owes no refund still cancels a booking with an unfinished record", async () => {
        await repo.saveEvent(cancelEvent());
        await repo.saveReservation(bookedRow());
        await repo.createRefundRecord(newRecord({ id: rrId("rr-in-flight"), reservationId: rid("resv-ann") }));

        expect(await repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "operator", CANCEL_AT)).toEqual({
          cancelled: true,
          released: true,
        });
      });

      it("AC30: when the record's insert fails inside the write, the write throws and cancels nothing", async () => {
        // An id that already exists makes the insert fail; the cancel must go with it.
        await repo.saveEvent(cancelEvent());
        await repo.saveReservation(bookedRow());
        await repo.createRefundRecord(newRecord({ id: rrId("rr-cancel"), reservationId: rid("resv-ann") }));
        await repo.finishRefundRecord({ id: rrId("rr-cancel"), state: "whole", movedCents: 59400, at: CANCEL_AT });
        expect(await repo.getRefundRecord(rrId("rr-cancel"))).not.toBeNull();

        await expect(
          repo.cancelBookingAndRelease(rid("resv-ann"), CANCEL_EVENT, "customer", CANCEL_AT, withoutActorId(owed())),
        ).rejects.toThrow();

        expect((await repo.getReservation(rid("resv-ann")))?.status).toBe("booked");
        expect((await repo.getEvent(CANCEL_EVENT))?.status).toBe("scheduled");
      });
    });

    // ── Recovery throttle (issue #460) ────────────────────────────────────────
    const THROTTLE_T0 = "2026-08-15T12:00:00.000Z";
    const COOLDOWN = "2026-08-15T12:15:00.000Z";

    it("recovery throttle: the first claim wins, a second inside the window loses", async () => {
      // The bound on the one unauthenticated endpoint that spends money per request.
      expect(await repo.claimRecoverySend("+12165550148", THROTTLE_T0, COOLDOWN)).toEqual({ claimed: true });
      expect(
        await repo.claimRecoverySend("+12165550148", "2026-08-15T12:05:00.000Z", COOLDOWN),
      ).toEqual({ claimed: false });
    });

    it("recovery throttle: the window expires, at the exact boundary", async () => {
      // Pinned at equality on both adapters — Postgres deletes on `cooldown_until <= now` and the
      // double blocks while `cooldownUntil > nowIso`, two spellings of one rule. A customer who
      // is permanently locked out of recovery is a worse failure than an extra text.
      await repo.claimRecoverySend("+12165550148", THROTTLE_T0, COOLDOWN);
      expect(await repo.claimRecoverySend("+12165550148", COOLDOWN, COOLDOWN)).toEqual({
        claimed: true,
      });
    });

    it("recovery throttle: one tick before expiry still blocks", async () => {
      await repo.claimRecoverySend("+12165550148", THROTTLE_T0, COOLDOWN);
      expect(
        await repo.claimRecoverySend("+12165550148", "2026-08-15T12:14:59.999Z", COOLDOWN),
      ).toEqual({ claimed: false });
    });

    it("recovery throttle: buckets are per contact", async () => {
      // One person's request must not throttle another's. The key is the canonicalized contact,
      // so this is also what stops "216-555-0148" and "+12165550148" being two free attempts —
      // the CALLER canonicalizes, and the contract is that distinct keys are independent.
      await repo.claimRecoverySend("+12165550148", THROTTLE_T0, COOLDOWN);
      expect(await repo.claimRecoverySend("dana@example.com", THROTTLE_T0, COOLDOWN)).toEqual({
        claimed: true,
      });
    });

    // ── Reservation catalog — write + read round-trip (12.1a) ──────────────────
    it("catalog: offering / location / block write + read round-trip", async () => {
      await repo.saveVessel(vessel()); // parent for blocks.vessel_id (DEC-131)
      const loc: Location = {
        id: asId<"LocationId">("loc-1"),
        name: "Dock",
        pickupDescription: "Meet at the dock",
        routeDescription: "Up the river",
      };
      await repo.saveLocation(loc);
      expect(await repo.getLocation(loc.id)).toEqual(loc);

      const off: Offering = {
        id: asId<"OfferingId">("off-1"),
        tenantId: TENANT,
        name: "Sunset Cruise",
        status: "live",
        vesselIds: [VESSEL],
        locationId: loc.id,
        schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["14:00"] },
        basePriceCents: 49900,
        priceVariations: [{ label: "Sat", applies: { kind: "weekdays", weekdays: [5] }, adjustment: { kind: "percent", percent: 10 } }],
        extraGuestPriceCents: 5000,
      };
      await repo.saveOffering(off);
      expect(await repo.getOffering(off.id)).toEqual(off);
      expect(await repo.listOfferings()).toHaveLength(1);

      const blk: Block = { id: asId<"BlockId">("blk-1"), kind: "vessel", vesselId: VESSEL, startDate: "2026-07-04", endDate: "2026-07-05" };
      await repo.saveBlock(blk);
      expect(await repo.listBlocks()).toEqual([blk]);
      await repo.removeBlock(blk.id);
      expect(await repo.listBlocks()).toEqual([]);
    });

    it("catalog: Offering gratuityKinds round-trip present and absent (DEC-124, 12.8)", async () => {
      await saveCatalogParents();
      const base: Offering = {
        id: asId<"OfferingId">("off-g"), tenantId: TENANT, name: "Tipped", status: "live",
        vesselIds: [VESSEL], locationId: asId<"LocationId">("loc-1"),
        schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["14:00"] },
        basePriceCents: 49900, priceVariations: [], extraGuestPriceCents: 5000,
      };
      await repo.saveOffering(base); // no per-kind config → code defaults apply
      const got = (await repo.getOffering(base.id))!;
      expect("gratuityKinds" in got).toBe(false); // omitted, not null
      const kinds = [
        { kind: "pre" as const, tiersBps: [1500, 2000, 2500], defaultBps: 2000, required: true },
        { kind: "post" as const, tiersBps: [1500, 2000, 2500], defaultBps: 2000, required: false },
      ];
      await repo.saveOffering({ ...base, gratuityKinds: kinds });
      expect((await repo.getOffering(base.id))!.gratuityKinds).toEqual(kinds);
    });

    it("catalog: Offering 12.8 display/config fields round-trip present and absent", async () => {
      await saveCatalogParents();
      const base: Offering = {
        id: asId<"OfferingId">("off-cfg"), tenantId: TENANT, name: "Configured", status: "draft",
        vesselIds: [VESSEL], locationId: asId<"LocationId">("loc-1"),
        schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["14:00"] },
        basePriceCents: 49900, priceVariations: [], extraGuestPriceCents: 5000,
      };
      await repo.saveOffering(base); // none of the optionals set
      const bare = (await repo.getOffering(base.id))!;
      for (const k of ["description", "tripLengthMinutes", "holdMinutes", "arriveBeforeMinutes", "addOnIds"]) {
        expect(k in bare).toBe(false); // omitted, not null
      }
      const full: Offering = {
        ...base,
        description: "**NO Pedaling Required** — party pontoons.",
        tripLengthMinutes: 100,
        holdMinutes: 100,
        arriveBeforeMinutes: 15,
        addOnIds: [asId<"AddOnId">("addon-flex"), asId<"AddOnId">("addon-hour")],
      };
      await repo.saveOffering(full);
      expect(await repo.getOffering(base.id)).toEqual(full);
      // clearing back to unset round-trips as absent again (upsert writes null)
      await repo.saveOffering(base);
      expect("addOnIds" in (await repo.getOffering(base.id))!).toBe(false);
    });

    it("add-on: round-trip incl. global required/active; upsert updates (#491)", async () => {
      const addOn: AddOn = {
        id: asId<"AddOnId">("addon-1"),
        tenantId: TENANT,
        label: "Extra hour",
        type: "flat",
        amountCents: 15000,
        required: false,
        active: true,
      };
      await repo.saveAddOn(addOn);
      expect(await repo.getAddOn(addOn.id)).toEqual(addOn);
      // Soft-retire + relabel is an upsert, not an insert.
      await repo.saveAddOn({ ...addOn, label: "Bonus hour", active: false });
      const updated = await repo.getAddOn(addOn.id);
      expect(updated).toMatchObject({ label: "Bonus hour", active: false });
      expect(await repo.listAddOns()).toHaveLength(1);
      expect(await repo.getAddOn(asId<"AddOnId">("addon-none"))).toBeNull();
    });

    // ── Customers (12.12b, DEC-132 / DEC-131) ─────────────────────────────────
    const customer = (over: Partial<Customer> = {}): Customer => ({
      id: asId<"CustomerId">("cust-1"),
      displayCode: "C-K7X3P9",
      name: "Jordan Ellis",
      phoneE164: "+12165550148",
      createdAt: "2026-07-22T12:00:00.000Z",
      active: true,
      ...over,
    });

    it("customer: round-trips incl. optional email/notes present and absent", async () => {
      const bare = customer();
      await repo.saveCustomer(bare);
      expect(await repo.getCustomer(bare.id)).toEqual(bare);
      // Optionals absent stay ABSENT, not null (exactOptionalPropertyTypes contract).
      const got = (await repo.getCustomer(bare.id))!;
      expect("email" in got).toBe(false);
      expect("notes" in got).toBe(false);

      const full = customer({ email: "jordan@example.com", notes: "Repeat guest" });
      await repo.saveCustomer(full);
      expect(await repo.getCustomer(full.id)).toEqual(full);
      expect(await repo.getCustomer(asId<"CustomerId">("cust-none"))).toBeNull();
    });

    it("customer: soft-retire is an upsert, never a delete", async () => {
      await repo.saveCustomer(customer());
      await repo.saveCustomer(customer({ active: false, name: "Jordan E." }));
      expect(await repo.getCustomer(asId<"CustomerId">("cust-1"))).toMatchObject({
        active: false,
        name: "Jordan E.",
      });
      expect(await repo.listCustomers()).toHaveLength(1);
    });

    it("customer: looked up by canonical phone and by display code", async () => {
      await repo.saveCustomer(customer());
      expect((await repo.getCustomerByPhone("+12165550148"))?.id).toBe("cust-1");
      expect((await repo.getCustomerByCode("C-K7X3P9"))?.id).toBe("cust-1");
      // Lookups are exact — canonicalization is the caller's job, not the adapter's.
      expect(await repo.getCustomerByPhone("2165550148")).toBeNull();
      expect(await repo.getCustomerByCode("c-k7x3p9")).toBeNull();
      expect(await repo.getCustomerByPhone("+12165550000")).toBeNull();
    });

    it("getOrCreateCustomerByPhone: creates once, then returns the SAME customer", async () => {
      const first = await repo.getOrCreateCustomerByPhone(customer());
      expect(first.created).toBe(true);

      // Same phone, different id/name/code — the phone wins; nothing is inserted or updated.
      const second = await repo.getOrCreateCustomerByPhone(
        customer({ id: asId<"CustomerId">("cust-2"), displayCode: "C-ZZZZZZ", name: "J. Ellis" }),
      );
      expect(second.created).toBe(false);
      expect(second.customer.id).toBe("cust-1");
      expect(second.customer.name).toBe("Jordan Ellis"); // NOT overwritten by the candidate
      expect(await repo.listCustomers()).toHaveLength(1);
    });

    it("getOrCreateCustomerByPhone: a different phone creates a second customer", async () => {
      await repo.getOrCreateCustomerByPhone(customer());
      const other = await repo.getOrCreateCustomerByPhone(
        customer({
          id: asId<"CustomerId">("cust-2"),
          displayCode: "C-AAAAAA",
          phoneE164: "+14405550102",
          name: "Dana Whit",
        }),
      );
      expect(other.created).toBe(true);
      expect(await repo.listCustomers()).toHaveLength(2);
    });

    it("reservation: cancelledBy round-trips present and absent (#724)", async () => {
      // Parity with `customerId` below: both adapters must agree that an unset optional is
      // ABSENT rather than null. The Postgres suite proves the column/bind/mapping separately;
      // this is the shared-behaviour half, so the in-memory double cannot drift.
      const cancelled = reservation({
        id: asId<"ReservationId">("resv-cancelled-by"),
        status: "cancelled",
        cancelledBy: "operator",
      });
      const live = reservation({ id: asId<"ReservationId">("resv-still-live") });
      await repo.saveReservation(cancelled);
      await repo.saveReservation(live);

      expect((await repo.getReservation(cancelled.id))!.cancelledBy).toBe("operator");
      // A live booking has no answer — absent, not null, and not a default.
      expect("cancelledBy" in (await repo.getReservation(live.id))!).toBe(false);
    });

    it("reservation: customerId round-trips present and absent, and lists per customer", async () => {
      await repo.saveCustomer(customer());
      const linked = reservation({
        id: asId<"ReservationId">("resv-linked"),
        customerId: asId<"CustomerId">("cust-1"),
      });
      const unlinked = reservation({ id: asId<"ReservationId">("resv-unlinked") });
      await repo.saveReservation(linked);
      await repo.saveReservation(unlinked);

      expect((await repo.getReservation(linked.id))!.customerId).toBe("cust-1");
      // Unlinked is ABSENT, not null — historical rows stay unlinked forever (DEC-132).
      expect("customerId" in (await repo.getReservation(unlinked.id))!).toBe(false);

      const history = await repo.listReservationsForCustomer(asId<"CustomerId">("cust-1"));
      expect(history.map((r) => String(r.id))).toEqual(["resv-linked"]);
      expect(await repo.listReservationsForCustomer(asId<"CustomerId">("cust-none"))).toEqual([]);
    });

    // ── Booking codes (#741, DEC-154) ─────────────────────────────────────────
    // The FK means every code here needs its reservation saved first — in Postgres an orphan
    // insert fails, and writing these tests against the double alone would hide that.
    const bookingCode = (over: Partial<BookingCode> = {}): BookingCode => ({
      code: "K3F9QZ2MX7RN4P",
      reservationId: asId<"ReservationId">("resv-coded"),
      createdAt: "2026-08-14T12:00:00.000Z",
      ...over,
    });

    it("booking code: round-trips, optionals absent stay absent", async () => {
      await repo.saveReservation(reservation({ id: asId<"ReservationId">("resv-coded") }));
      const row = bookingCode();
      await repo.saveBookingCode(row);

      const got = (await repo.getBookingCode(row.code))!;
      expect(got).toEqual(row);
      expect("expiresAt" in got).toBe(false);
      expect("revokedAt" in got).toBe(false);
      expect(await repo.getBookingCode("NOTAREALCODE00")).toBeNull();
    });

    it("booking code: a duplicate code THROWS — the mint retries, it never overwrites", async () => {
      // The behaviour `ensureBookingCode`'s retry loop is built on, and the reason the in-memory
      // double enforces this one constraint: an upsert would repoint a live customer link at a
      // different booking.
      await repo.saveReservation(reservation({ id: asId<"ReservationId">("resv-coded") }));
      await repo.saveReservation(reservation({ id: asId<"ReservationId">("resv-other") }));
      await repo.saveBookingCode(bookingCode());
      await expect(
        repo.saveBookingCode(bookingCode({ reservationId: asId<"ReservationId">("resv-other") })),
      ).rejects.toThrow();
      // The original still points where it did.
      expect((await repo.getBookingCode("K3F9QZ2MX7RN4P"))!.reservationId).toBe("resv-coded");
    });

    it("booking code: lists every code for a reservation, newest first", async () => {
      await repo.saveReservation(reservation({ id: asId<"ReservationId">("resv-coded") }));
      await repo.saveReservation(reservation({ id: asId<"ReservationId">("resv-other") }));
      await repo.saveBookingCode(bookingCode({ code: "AAAAAAAAAAAAAA", createdAt: "2026-08-01T00:00:00.000Z" }));
      await repo.saveBookingCode(bookingCode({ code: "BBBBBBBBBBBBBB", createdAt: "2026-08-09T00:00:00.000Z" }));
      await repo.saveBookingCode(
        bookingCode({ code: "CCCCCCCCCCCCCC", reservationId: asId<"ReservationId">("resv-other") }),
      );

      const mine = await repo.listBookingCodesForReservation(asId<"ReservationId">("resv-coded"));
      expect(mine.map((c) => c.code)).toEqual(["BBBBBBBBBBBBBB", "AAAAAAAAAAAAAA"]);
      expect(await repo.listBookingCodesForReservation(asId<"ReservationId">("resv-none"))).toEqual([]);
    });

    it("booking code: revoke stamps once and is idempotent, and revoked rows still RESOLVE", async () => {
      await repo.saveReservation(reservation({ id: asId<"ReservationId">("resv-coded") }));
      await repo.saveBookingCode(bookingCode());

      await repo.revokeBookingCode("K3F9QZ2MX7RN4P", "2026-08-14T13:00:00.000Z");
      // Still readable — the caller needs the row to tell the customer "this link was replaced"
      // instead of the generic "never existed". Filtering it out here would erase that difference.
      const revoked = (await repo.getBookingCode("K3F9QZ2MX7RN4P"))!;
      expect(revoked.revokedAt).toBe("2026-08-14T13:00:00.000Z");

      // A second revoke keeps the FIRST timestamp — when the link died is the fact support needs.
      await repo.revokeBookingCode("K3F9QZ2MX7RN4P", "2026-08-20T00:00:00.000Z");
      expect((await repo.getBookingCode("K3F9QZ2MX7RN4P"))!.revokedAt).toBe("2026-08-14T13:00:00.000Z");

      // An unknown code is a no-op, not an error.
      await expect(repo.revokeBookingCode("NOTAREALCODE00", "2026-08-14T13:00:00.000Z")).resolves.toBeUndefined();
    });

    it("booking code: expiresAt round-trips when set", async () => {
      await repo.saveReservation(reservation({ id: asId<"ReservationId">("resv-coded") }));
      await repo.saveBookingCode(bookingCode({ expiresAt: "2026-09-01T00:00:00.000Z" }));
      expect((await repo.getBookingCode("K3F9QZ2MX7RN4P"))!.expiresAt).toBe("2026-09-01T00:00:00.000Z");
    });

    it("catalog: Offering includedGuestCount round-trips present and absent (12.8)", async () => {
      await saveCatalogParents();
      const base: Offering = {
        id: asId<"OfferingId">("off-inc"), tenantId: TENANT, name: "Counted", status: "live",
        vesselIds: [VESSEL], locationId: asId<"LocationId">("loc-1"),
        schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: ["14:00"] },
        basePriceCents: 49900, priceVariations: [], extraGuestPriceCents: 5000,
      };
      await repo.saveOffering(base); // no includedGuestCount
      expect("includedGuestCount" in (await repo.getOffering(base.id))!).toBe(false); // omitted, not null
      await repo.saveOffering({ ...base, includedGuestCount: 8 });
      expect((await repo.getOffering(base.id))!.includedGuestCount).toBe(8);
      // clearing it back to unset round-trips as absent again
      await repo.saveOffering(base);
      expect("includedGuestCount" in (await repo.getOffering(base.id))!).toBe(false);
    });

    // ── Gratuity (DEC-124, 12.3) ──────────────────────────────────────────────
    const gratuity = (over: Partial<Gratuity> = {}): Gratuity => ({
      id: asId<"GratuityId">("grat_pre_cs1"),
      eventId: EVENT,
      reservationId: asId<"ReservationId">("resv-1"),
      kind: "pre",
      amountCents: 9980,
      bps: 2000,
      stripeCheckoutSessionId: "cs1",
      createdAt: "2026-07-04T12:00:00.000Z",
      ...over,
    });

    it("gratuity: save + list by event + list all; deterministic id is idempotent", async () => {
      // Parents for gratuity's FKs on event_id + reservation_id (DEC-131).
      await repo.saveEvent(event());
      await repo.saveReservation(reservation());
      expect(await repo.listAllGratuities()).toEqual([]);
      await repo.saveGratuity(gratuity());
      await repo.saveGratuity(gratuity()); // same id ⇒ no duplicate
      expect(await repo.listGratuitiesForEvent(EVENT)).toEqual([gratuity()]);
      expect(await repo.listAllGratuities()).toHaveLength(1);
      // a post gratuity on the same event is a distinct row (no bps — free amount)
      const postGrat: Gratuity = {
        id: asId<"GratuityId">("grat_post_cs2"), eventId: EVENT,
        reservationId: asId<"ReservationId">("resv-1"), kind: "post",
        amountCents: 5000, stripeCheckoutSessionId: "cs2", createdAt: "2026-07-04T13:00:00.000Z",
      };
      await repo.saveGratuity(postGrat);
      expect(await repo.listGratuitiesForEvent(EVENT)).toHaveLength(2);
      // bps omitted (post) stays omitted, not null
      const post = (await repo.listGratuitiesForEvent(EVENT)).find((g) => g.kind === "post")!;
      expect("bps" in post).toBe(false);
      // a gratuity on a different event isn't returned (the other event must exist — DEC-131)
      await repo.saveEvent(event({ id: asId<"EventId">("evt-other"), time: "16:00" }));
      await repo.saveGratuity(gratuity({ id: asId<"GratuityId">("grat_pre_cs3"), eventId: asId<"EventId">("evt-other") }));
      expect(await repo.listGratuitiesForEvent(EVENT)).toHaveLength(2);
      expect(await repo.listAllGratuities()).toHaveLength(3);
    });

    // ── Payments (DEC-107) ────────────────────────────────────────────────────
    const payment = (over: Partial<Payment> = {}): Payment => ({
      id: asId<"PaymentId">("pay-1"),
      reservationId: asId<"ReservationId">("resv-1"),
      method: "stripe",
      kind: "full",
      amountCents: 53521,
      taxCents: 3621,
      currency: "usd",
      status: "succeeded",
      createdAt: "2026-07-12T00:00:00.000Z",
      stripeCheckoutSessionId: "cs_test_1",
      ...over,
    });

    it("payment config: defaults when unset; per-field override round-trips (DEC-107)", async () => {
      // The fixed deposit (issue #1250) replaced the mode and the percent; the deposit is optional
      // at checkout, so an unconfigured environment offers $100 and the customer may decline it.
      expect(await repo.getPaymentConfig()).toEqual({
        depositCents: 10000,
        taxRateBps: 725,
        serviceFeeBps: 300,
        balanceDueDaysBeforeEvent: 30,
        balanceReleaseDaysBeforeEvent: 21,
        balanceRetryDaysAfterDue: [3, 6],
      });
      await repo.setPaymentConfig({ depositCents: 15000, taxRateBps: 800 }, "2026-07-12T00:00:00.000Z");
      const cfg = await repo.getPaymentConfig();
      expect(cfg.depositCents).toBe(15000);
      expect(cfg.taxRateBps).toBe(800);
      expect(cfg.balanceReleaseDaysBeforeEvent).toBe(21); // untouched field keeps its default
    });

    // The deposit's stored value (issue #1250). The parse's edge cases are `parseDepositCents`'s
    // (`payment-config.test.ts`); here, one case either side proves the read goes through it.
    describe("payment config — the deposit and the balance dates (issue #1250)", () => {
      const AT = "2026-07-12T00:00:00.000Z";
      afterEach(() => vi.restoreAllMocks());

      it("AC1: no deposit, balance-due or release row reads as 10000, 30 and 21", async () => {
        const cfg = await repo.getPaymentConfig();
        expect(cfg.depositCents).toBe(10000);
        expect(cfg.balanceDueDaysBeforeEvent).toBe(30);
        expect(cfg.balanceReleaseDaysBeforeEvent).toBe(21);
      });

      it("AC1: each of the three round-trips its own value", async () => {
        await repo.setPaymentConfig(
          { depositCents: 7500, balanceDueDaysBeforeEvent: 45, balanceReleaseDaysBeforeEvent: 28 },
          AT,
        );
        const cfg = await repo.getPaymentConfig();
        expect(cfg.depositCents).toBe(7500);
        expect(cfg.balanceDueDaysBeforeEvent).toBe(45);
        expect(cfg.balanceReleaseDaysBeforeEvent).toBe(28);
      });

      it("AC2: a stored deposit that is not whole cents reads as 10000 and is logged", async () => {
        await repo.setPaymentConfig({ depositCents: 10.5 }, AT);
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        expect((await repo.getPaymentConfig()).depositCents).toBe(10000);
        expect(err).toHaveBeenCalledOnce();
      });

      it("AC2: a whole deposit is read without a log line", async () => {
        await repo.setPaymentConfig({ depositCents: 15000 }, AT);
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        expect((await repo.getPaymentConfig()).depositCents).toBe(15000);
        expect(err).not.toHaveBeenCalled();
      });
    });

    // The balance retry days (issue #1254). Their parse's edge cases are `parseBalanceRetryDays`'s
    // (`payment-config.test.ts`); here, one stored list either side proves both adapters read through it.
    describe("payment config — the balance retry days (issue #1254)", () => {
      const AT = "2026-07-12T00:00:00.000Z";
      afterEach(() => vi.restoreAllMocks());

      it("AC4: no row reads as [3, 6]; a stored list round-trips without a log line", async () => {
        expect((await repo.getPaymentConfig()).balanceRetryDaysAfterDue).toEqual([3, 6]);
        await repo.setPaymentConfig({ balanceRetryDaysAfterDue: [2, 5] }, AT);
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        expect((await repo.getPaymentConfig()).balanceRetryDaysAfterDue).toEqual([2, 5]);
        expect(err).not.toHaveBeenCalled();
      });

      it("AC4: a stored list that does not parse reads as [3, 6] and is logged", async () => {
        await repo.setPaymentConfig({ balanceRetryDaysAfterDue: [0] }, AT);
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        expect((await repo.getPaymentConfig()).balanceRetryDaysAfterDue).toEqual([3, 6]);
        expect(err).toHaveBeenCalledOnce();
      });
    });

    it("booking cutoff: 0 when unset; whole hours round-trip, 0 included (DEC-193)", async () => {
      expect(await repo.getBookingCutoffHours()).toBe(0);
      await repo.setBookingCutoffHours(24, "2026-07-12T00:00:00.000Z");
      expect(await repo.getBookingCutoffHours()).toBe(24);
      await repo.setBookingCutoffHours(0, "2026-07-12T00:05:00.000Z");
      expect(await repo.getBookingCutoffHours()).toBe(0);
    });

    // The write stores what it is given and the read canonicalizes, on both adapters (issue #1159).
    describe("contact phone", () => {
      const AT = "2026-07-12T00:00:00.000Z";
      afterEach(() => vi.restoreAllMocks());

      it("AC1: no row reads as null, and nothing is logged", async () => {
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        expect(await repo.getContactPhone()).toBeNull();
        expect(err).not.toHaveBeenCalled();
      });

      it.each(["", "   "])("AC1: a blank row (%j) reads as null, and nothing is logged", async (raw) => {
        await repo.setContactPhone(raw, AT);
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        expect(await repo.getContactPhone()).toBeNull();
        expect(err).not.toHaveBeenCalled();
      });

      it.each(["(216) 555-0100", "216-555-0100", "+12165550100"])("AC2: a row of %j reads as +12165550100", async (raw) => {
        await repo.setContactPhone(raw, AT);
        expect(await repo.getContactPhone()).toBe("+12165550100");
      });

      it("AC2: a second write replaces the first", async () => {
        await repo.setContactPhone("(330) 555-0199", AT);
        await repo.setContactPhone("(216) 555-0100", "2026-07-12T00:05:00.000Z");
        expect(await repo.getContactPhone()).toBe("+12165550100");
      });

      it("AC3: a row canonicalizePhone rejects reads as null, with one log line", async () => {
        await repo.setContactPhone("call Drew", AT);
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        expect(await repo.getContactPhone()).toBeNull();
        expect(err).toHaveBeenCalledOnce();
      });
    });

    it("payments: save/get/listForReservation; idempotent upsert on id; optional stripe ids", async () => {
      // Parent for payments' FK on reservation_id (DEC-131).
      await repo.saveReservation(reservation());
      await repo.savePayment(payment());
      const got = await repo.getPayment(asId<"PaymentId">("pay-1"));
      expect(got).toEqual(payment());
      // idempotent: same id again doesn't duplicate
      await repo.savePayment(payment({ amountCents: 53521 }));
      expect(await repo.listPaymentsForReservation(asId<"ReservationId">("resv-1"))).toHaveLength(1);
      // a balance payment for the same reservation is a second row
      await repo.savePayment(payment({ id: asId<"PaymentId">("pay-2"), kind: "balance", stripeCheckoutSessionId: "cs_test_2" }));
      expect(await repo.listPaymentsForReservation(asId<"ReservationId">("resv-1"))).toHaveLength(2);
      // listAllPayments spans reservations — the purchases list's rollup read (12.12a).
      expect(await repo.listAllPayments()).toHaveLength(2);
      // optional stripePaymentIntentId omitted stays omitted (not undefined)
      expect("stripePaymentIntentId" in got!).toBe(false);
      // gratuityCents (DEC-124, 12.3): absent stays omitted; present round-trips
      expect("gratuityCents" in got!).toBe(false);
      await repo.savePayment(payment({ id: asId<"PaymentId">("pay-3"), gratuityCents: 9980, stripeCheckoutSessionId: "cs_test_3" }));
      expect((await repo.getPayment(asId<"PaymentId">("pay-3")))!.gratuityCents).toBe(9980);
      // serviceFeeCents (DEC-134, 12.5): absent stays omitted; present round-trips
      expect("serviceFeeCents" in got!).toBe(false);
      await repo.savePayment(payment({ id: asId<"PaymentId">("pay-4"), serviceFeeCents: 1497, stripeCheckoutSessionId: "cs_test_4" }));
      expect((await repo.getPayment(asId<"PaymentId">("pay-4")))!.serviceFeeCents).toBe(1497);
      // flexCents (16.8): absent stays omitted; present round-trips
      expect("flexCents" in got!).toBe(false);
      await repo.savePayment(payment({ id: asId<"PaymentId">("pay-4f"), flexCents: 3000, stripeCheckoutSessionId: "cs_test_4f" }));
      expect((await repo.getPayment(asId<"PaymentId">("pay-4f")))!.flexCents).toBe(3000);
      // receiptUrl (#679): absent stays omitted; present round-trips. Absent is the normal
      // state for every payment written before #679 and for any whose lookup failed, so the
      // omitted case is the one the guest page actually branches on.
      expect("receiptUrl" in got!).toBe(false);
      await repo.savePayment(
        payment({
          id: asId<"PaymentId">("pay-5"),
          stripeCheckoutSessionId: "cs_test_5",
          receiptUrl: "https://pay.stripe.com/receipts/abc123",
        }),
      );
      expect((await repo.getPayment(asId<"PaymentId">("pay-5")))!.receiptUrl).toBe(
        "https://pay.stripe.com/receipts/abc123",
      );
    });

    it("resurrecting a cancelled slot re-freezes price and duration IDENTICALLY on both adapters (#616)", async () => {
      // The divergence code review caught: postgres writes `price`/`duration_minutes` from
      // `?? null` unconditionally, so a candidate carrying neither NULLS them. An in-memory
      // version that only overwrote when defined kept the DEAD booking's numbers — a resurrected
      // slot priced at the previous customer's fare, on one adapter only.
      const slot = { vesselId: asId<"VesselId">("v-res"), date: "2026-08-21", time: "13:30" };
      const first = {
        id: eventIdForSlot(slot.vesselId, slot.date, slot.time),
        ...slot,
        capacity: 12,
        status: "scheduled" as const,
        source: "muster" as const,
        price: 50000,
        durationMinutes: 100,
      };
      await repo.saveReservation(pendingRow({ id: rid("pend-res-1"), ...slot }));
      const won = await repo.bookPendingIfHullFree(rid("pend-res-1"), first, PATCH, SINCE);
      expect(won.result).toBe("won");

      expect(await repo.cancelBookingAndRelease(rid("pend-res-1"), first.id, "customer", NOW)).toEqual({
        cancelled: true,
        released: true,
      });

      // Re-book with NO price and NO duration — both must come back absent, not inherited.
      await repo.saveReservation(pendingRow({ id: rid("pend-res-2"), ...slot, customerName: "Ben", partySize: 2 }));
      const again = await repo.bookPendingIfHullFree(
        rid("pend-res-2"),
        { id: first.id, ...slot, capacity: 8, status: "scheduled", source: "muster" },
        PATCH,
        SINCE,
      );
      expect(again.result).toBe("won");
      const revived = await repo.getEvent(first.id);
      expect(revived?.status).toBe("scheduled");
      expect(revived?.capacity).toBe(8);
      expect(revived?.price).toBeUndefined();
      expect(revived?.durationMinutes).toBeUndefined();
    });

    it("getPaymentByIntentId: finds the row a refund event names, or null (#616)", async () => {
      // The `charge.refunded` handler's only handle on the ledger — a Stripe refund event
      // carries the PaymentIntent, never Muster's payment id. Contract-tested because the two
      // implementations diverge in shape (indexed SQL lookup vs a linear find over a Map) and
      // a mismatch means a dashboard refund reconciles on one adapter and silently doesn't on
      // the other, which is the exact failure #616 exists to remove.
      await repo.saveReservation(reservation());
      await repo.savePayment(payment({ stripePaymentIntentId: "pi_live_1" }));
      // A second row with NO intent id — it must never be returned as a false match for a
      // lookup, and it must not throw the linear scan off.
      await repo.savePayment(payment({ id: asId<"PaymentId">("pay-2"), stripeCheckoutSessionId: "cs_test_2" }));

      expect(await repo.getPaymentByIntentId("pi_live_1")).toMatchObject({ id: "pay-1" });
      expect(await repo.getPaymentByIntentId("pi_never_seen")).toBeNull();
    });

    it("markPaymentRefunded: derives status from the row's own amount, accumulates, never rewinds (#522)", async () => {
      // The one sanctioned mutation of an otherwise insert-only row. Contract-tested because
      // the two implementations express the same rule differently — postgres does it in SQL
      // with `greatest(coalesce(...))`, in-memory with `Math.max` — and a divergence here
      // means refunded money is misreported on exactly one of the two.
      await repo.saveReservation(reservation());
      await repo.savePayment(payment()); // amountCents 53520 per the fixture
      const id = asId<"PaymentId">("pay-1");
      const amount = (await repo.getPayment(id))!.amountCents;

      // Partial: status reflects that money is still held.
      await repo.markPaymentRefunded(id, 1000);
      expect(await repo.getPayment(id)).toMatchObject({
        status: "partially_refunded",
        refundedCents: 1000,
      });

      // A second partial accumulates to the larger total, not a replacement of the smaller.
      await repo.markPaymentRefunded(id, 2500);
      expect((await repo.getPayment(id))!.refundedCents).toBe(2500);

      // A redelivered SMALLER refund can't rewind the total or downgrade the status.
      await repo.markPaymentRefunded(id, amount);
      await repo.markPaymentRefunded(id, 1);
      expect(await repo.getPayment(id)).toMatchObject({ status: "refunded", refundedCents: amount });

      // Nothing else on the row moved.
      expect((await repo.getPayment(id))!.amountCents).toBe(amount);
      // Unknown id is a silent no-op, not a throw — the webhook must not 500 over it.
      await repo.markPaymentRefunded(asId<"PaymentId">("pay-nope"), 100);
    });

    it("markPaymentDisputed: moves both ways, never over a refund, no-ops on an unknown id (issue #723)", async () => {
      // The second sanctioned mutation, contract-tested for the same reason as the first: the
      // two implementations express one rule in different languages — postgres with a
      // `status not in (...)` predicate, in-memory with an early return — and a divergence
      // means a chargeback is visible on exactly one of the two.
      await repo.saveReservation(reservation());
      await repo.savePayment(payment());
      const id = asId<"PaymentId">("pay-1");

      await repo.markPaymentDisputed(id, "disputed");
      expect(await repo.getPayment(id)).toMatchObject({ status: "disputed" });

      // Redelivery of the same event is the same write, not an error or an accumulation.
      await repo.markPaymentDisputed(id, "disputed");
      expect(await repo.getPayment(id)).toMatchObject({ status: "disputed" });

      // A dispute legitimately moves BACKWARDS when we win — unlike a refund total, which is
      // monotonic. The row becomes ordinary revenue again.
      await repo.markPaymentDisputed(id, "succeeded");
      expect(await repo.getPayment(id)).toMatchObject({ status: "succeeded" });

      await repo.markPaymentDisputed(id, "dispute_lost");
      expect(await repo.getPayment(id)).toMatchObject({ status: "dispute_lost" });

      // ...but a LOST dispute is terminal. Stripe does not guarantee delivery order, so a stale
      // `charge.dispute.updated` can land after the `closed` that resolved it — and the dispute
      // being closed, nothing further will ever arrive to correct the row.
      await repo.markPaymentDisputed(id, "disputed");
      expect(await repo.getPayment(id)).toMatchObject({ status: "dispute_lost" });

      // A REFUNDED row is not overwritten: the refund status carries `refundedCents`, which a
      // dispute status would erase, and both already count as not-paid. Refund detail wins.
      await repo.savePayment(
        payment({ id: asId<"PaymentId">("pay-refunded"), stripePaymentIntentId: "pi_refunded" }),
      );
      const refunded = asId<"PaymentId">("pay-refunded");
      await repo.markPaymentRefunded(refunded, 1000);
      await repo.markPaymentDisputed(refunded, "disputed");
      expect(await repo.getPayment(refunded)).toMatchObject({
        status: "partially_refunded",
        refundedCents: 1000,
      });

      // Unknown id is a silent no-op, not a throw — the webhook must not 500 over it.
      await repo.markPaymentDisputed(asId<"PaymentId">("pay-nope"), "disputed");
    });

    it("reservation catalog: a fresh repo reads empty (DEC-125)", async () => {
      // Empty on both adapters before anything is written (write round-trip is covered by
      // "catalog: offering / location / block write + read round-trip" above, added in 12.1a).
      expect(await repo.listOfferings()).toEqual([]);
      expect(await repo.getOffering(asId<"OfferingId">("off-none"))).toBeNull();
      expect(await repo.listLocations()).toEqual([]);
      expect(await repo.getLocation(asId<"LocationId">("loc-none"))).toBeNull();
      expect(await repo.listBlocks()).toEqual([]);
    });

    it("reservations: nullable phone present and absent; listForEvent", async () => {
      // `checkoutAttempts: 0` on every expectation below is the ONE field a stored row carries that
      // its caller did not supply (15.9). The column is `not null default 0`, so Postgres cannot
      // hand back anything else, and holding the double to the same promise is the point — a
      // `toEqual` here is what would otherwise let the two adapters drift on it.
      const stored = (over: Partial<Reservation> = {}): Reservation => ({
        ...reservation(over),
        checkoutAttempts: 0,
      });
      await repo.saveReservation(reservation()); // no phone/email
      const got = await repo.getReservation(asId<"ReservationId">("resv-1"));
      expect(got).toEqual(stored());
      expect("phone" in got!).toBe(false);
      await repo.saveReservation(reservation({ phone: "555", email: "b@x.io" }));
      expect(await repo.listReservationsForEvent(EVENT)).toEqual([
        stored({ phone: "555", email: "b@x.io" }),
      ]);
      // updatedAt round-trips (DEC-029); absent stays absent
      expect("updatedAt" in got!).toBe(false);
      await repo.saveReservation(reservation({ updatedAt: "2026-06-10T12:00:00.000Z" }));
      expect(await repo.getReservation(asId<"ReservationId">("resv-1"))).toEqual(
        stored({ updatedAt: "2026-06-10T12:00:00.000Z" }),
      );
    });

    it("shifts: eventIds round-trip; splitCutTime optional", async () => {
      await repo.saveShift(shift());
      const got = await repo.getShift(SHIFT);
      expect(got).toEqual(shift());
      expect("splitCutTime" in got!).toBe(false);
      // splitCutTime round-trips (DEC-083) and clears back to absent (merge/collapse).
      await repo.saveShift(shift({ splitCutTime: "14:00" }));
      expect(await repo.getShift(SHIFT)).toMatchObject({ splitCutTime: "14:00" });
      await repo.saveShift(shift());
      expect("splitCutTime" in (await repo.getShift(SHIFT))!).toBe(false);
    });

    it("shifts: earliestStart round-trips, and ABSENT stays absent (#740)", async () => {
      // The change-detection watermark. Two properties, both load-bearing:
      //
      //  - A stored instant must come back byte-identical, or every form after a restart
      //    compares a good value against a mangled one and announces a retime that never
      //    happened — to every crew member on the boat, at whatever hour the tick runs.
      //  - ABSENT must stay ABSENT. `form-shifts.ts` reads absent as "unknown" and refuses
      //    to call it a change; if a round trip turned it into any present value, the first
      //    form after deploy would compare that against a real instant and fire a
      //    fleet-wide false retime.
      //
      // The field is `string | undefined` with NO null case, so there is exactly one
      // "unknown" and one representation of it. An earlier version of this comment claimed
      // to prove that absent and `null` stay distinct across both adapters — it did not
      // test that, and postgres cannot represent it (`opt()` maps SQL NULL to an absent
      // key). Narrowing the type removed the distinction rather than leaving a claim the
      // test didn't back (@code-review).
      await repo.saveShift(shift());
      expect("earliestStart" in (await repo.getShift(SHIFT))!).toBe(false);

      await repo.saveShift(shift({ earliestStart: "2026-05-16T19:30:00.000Z" }));
      expect(await repo.getShift(SHIFT)).toMatchObject({
        earliestStart: "2026-05-16T19:30:00.000Z",
      });

      // And it clears back to absent when a later form has nothing to record.
      await repo.saveShift(shift());
      expect("earliestStart" in (await repo.getShift(SHIFT))!).toBe(false);
    });

    it("seats: round-trip + listForShift; assignedCrewMemberId optional", async () => {
      await repo.saveShift(shift());
      await repo.saveSeat(seat());
      expect(await repo.getSeat(SEAT)).toEqual(seat());
      await repo.saveSeat(seat({ state: "Confirmed", assignedCrewMemberId: CREW }));
      expect(await repo.getSeat(SEAT)).toEqual(
        seat({ state: "Confirmed", assignedCrewMemberId: CREW }),
      );
      expect(await repo.listSeatsForShift(SHIFT)).toHaveLength(1);
    });

    it("seats: acquiredVia provenance round-trips and is optional (#196)", async () => {
      await repo.saveShift(shift());
      // Absent → stays absent (exactOptionalPropertyTypes; toEqual(seat()) asserts it).
      await repo.saveSeat(seat());
      expect((await repo.getSeat(SEAT))?.acquiredVia).toBeUndefined();
      // Set on saveSeat → round-trips.
      const placed = seat({ state: "Confirmed", assignedCrewMemberId: CREW, acquiredVia: "operator" });
      await repo.saveSeat(placed);
      expect(await repo.getSeat(SEAT)).toEqual(placed);
      // Preserved through the CAS write (claimSeat sets it this way).
      await repo.saveSeat(seat()); // reset to Open
      const claimed = seat({ state: "Confirmed", assignedCrewMemberId: CREW, acquiredVia: "self_claim" });
      expect(await repo.saveSeatIfState(claimed, "Open")).toBe(true);
      expect((await repo.getSeat(SEAT))?.acquiredVia).toBe("self_claim");
    });

    it("seats: override flag round-trips and is optional (8.5)", async () => {
      await repo.saveShift(shift());
      // Absent on a derived seat → stays absent (exactOptionalPropertyTypes).
      await repo.saveSeat(seat());
      expect((await repo.getSeat(SEAT))?.override).toBeUndefined();
      // An operator-added override seat round-trips true.
      const added = seat({ kind: "supernumerary", override: true });
      await repo.saveSeat(added);
      expect(await repo.getSeat(SEAT)).toEqual(added);
      // The CAS write preserves the override flag (both adapters — the parity
      // invariant every claim relies on, since callers spread the repo-read seat).
      await repo.saveSeat(seat({ override: true })); // required, Open, override
      const claimed = seat({ state: "Claimed", assignedCrewMemberId: CREW, override: true });
      expect(await repo.saveSeatIfState(claimed, "Open")).toBe(true);
      expect((await repo.getSeat(SEAT))?.override).toBe(true);
    });

    it("saveSeatIfState: applies on match, no-op on mismatch", async () => {
      await repo.saveShift(shift());
      await repo.saveSeat(seat()); // Open
      const ok = await repo.saveSeatIfState(
        seat({ state: "Claimed", assignedCrewMemberId: CREW }),
        "Open",
      );
      expect(ok).toBe(true);
      expect((await repo.getSeat(SEAT))!.state).toBe("Claimed");
      // Now the stored state is Claimed; a guard expecting Open must fail + not write.
      const no = await repo.saveSeatIfState(
        seat({ state: "Confirmed", assignedCrewMemberId: asId<"CrewMemberId">("crew-b") }),
        "Open",
      );
      expect(no).toBe(false);
      expect((await repo.getSeat(SEAT))!.state).toBe("Claimed"); // unchanged
      expect((await repo.getSeat(SEAT))!.assignedCrewMemberId).toBe(CREW);
    });

    it("saveSeatIfState: returns false for a seat that doesn't exist", async () => {
      // Both adapters agree: a CAS on an absent row applies nothing → false.
      const ok = await repo.saveSeatIfState(seat({ state: "Claimed" }), "Open");
      expect(ok).toBe(false);
      expect(await repo.getSeat(SEAT)).toBeNull();
    });

    it("saveSeatIfState: exactly one of two concurrent claims wins (REQ-CLAIM-1)", async () => {
      await repo.saveShift(shift());
      await repo.saveSeat(seat()); // Open
      const [a, b] = await Promise.all([
        repo.saveSeatIfState(seat({ state: "Claimed", assignedCrewMemberId: asId<"CrewMemberId">("crew-a") }), "Open"),
        repo.saveSeatIfState(seat({ state: "Claimed", assignedCrewMemberId: asId<"CrewMemberId">("crew-b") }), "Open"),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1); // exactly one winner
      expect((await repo.getSeat(SEAT))!.state).toBe("Claimed");
    });

    it("removeSeat: deletes the row; absent-id is a no-op", async () => {
      await repo.saveShift(shift());
      await repo.saveSeat(seat());
      await repo.removeSeat(SEAT);
      expect(await repo.getSeat(SEAT)).toBeNull();
      expect(await repo.listSeatsForShift(SHIFT)).toHaveLength(0);
      await repo.removeSeat(SEAT); // idempotent — already gone
    });

    it("removeShift: deletes the row; absent-id is a no-op (DEC-083 merge teardown)", async () => {
      await repo.saveShift(shift());
      await repo.removeShift(SHIFT);
      expect(await repo.getShift(SHIFT)).toBeNull();
      expect(await repo.listShifts()).toHaveLength(0);
      await repo.removeShift(SHIFT); // idempotent — already gone
    });

    it("asks: optional response fields present and absent; listForSeat", async () => {
      await repo.saveAsk(ask());
      const got = await repo.getAsk(asId<"AskId">("ask-1"));
      expect(got).toEqual(ask());
      expect("respondedAt" in got!).toBe(false);
      await repo.saveAsk(ask({ respondedAt: "2026-07-01T12:01:00.000Z", response: "accepted" }));
      expect(await repo.listAsksForSeat(SEAT)).toEqual([
        ask({ respondedAt: "2026-07-01T12:01:00.000Z", response: "accepted" }),
      ]);
    });

    it("removeAsk: deletes the row; absent id is a no-op (#94 seed reset)", async () => {
      await repo.saveAsk(ask());
      await repo.removeAsk(asId<"AskId">("ask-1"));
      expect(await repo.getAsk(asId<"AskId">("ask-1"))).toBeNull();
      expect(await repo.listAsksForSeat(SEAT)).toHaveLength(0);
      // Removing something already gone must not throw.
      await expect(repo.removeAsk(asId<"AskId">("ghost"))).resolves.toBeUndefined();
    });

    it("reliability log: append-only, insertion order, filtered by crew", async () => {
      await repo.logReliabilityEvent(relEvent("rel-1", "ask_sent"));
      await repo.logReliabilityEvent(relEvent("rel-2", "ask_accepted"));
      await repo.logReliabilityEvent({
        ...relEvent("rel-3", "ask_sent"),
        crewMemberId: asId<"CrewMemberId">("crew-b"),
      });
      const mine = await repo.reliabilityEventsFor(CREW);
      expect(mine.map((e) => e.type)).toEqual(["ask_sent", "ask_accepted"]); // order preserved, crew-b excluded
      expect(mine[0]!.metadata).toEqual({ seatId: SEAT, shiftId: SHIFT });
    });

    it("sms consent: append-only, insertion order, filtered by crew; null phone round-trips", async () => {
      const consent = (id: string, over: Partial<SmsConsent> = {}): SmsConsent => ({
        id: asId<"SmsConsentId">(id),
        crewMemberId: CREW,
        email: "a@x.io",
        phone: "+15551234567",
        disclosureVersion: "v1",
        disclosureText: "I agree to receive SMS …",
        consentedAt: "2026-07-03T04:00:00.000Z",
        ...over,
      });
      await repo.recordSmsConsent(consent("con-1"));
      await repo.recordSmsConsent(consent("con-2", { phone: null }));
      await repo.recordSmsConsent(consent("con-3", { crewMemberId: CREW_B }));
      const mine = await repo.listSmsConsentsForCrew(CREW);
      expect(mine.map((c) => c.id)).toEqual(["con-1", "con-2"]); // order preserved, crew-b excluded
      expect(mine[1]!.phone).toBeNull(); // null phone round-trips
      expect(mine[0]!.disclosureVersion).toBe("v1");
    });

    it("guest contacts: upsert-latest by reservation, filtered by shift", async () => {
      const contact = (over: Partial<GuestContact> = {}): GuestContact => ({
        reservationId: asId<"ReservationId">("resv-1"),
        shiftId: SHIFT,
        contactedBy: "crew-a",
        contactedByName: "Quint",
        contactedAt: "2026-07-10T14:00:00.000Z",
        ...over,
      });
      await repo.recordGuestContact(contact());
      // Re-texting the same booking overwrites (latest wins) — not a second row.
      await repo.recordGuestContact(
        contact({ contactedBy: "crew-b", contactedByName: "Hooper", contactedAt: "2026-07-10T15:00:00.000Z" }),
      );
      // A different booking on the same shift, and one on another shift.
      await repo.recordGuestContact(contact({ reservationId: asId<"ReservationId">("resv-2") }));
      await repo.recordGuestContact(
        contact({ reservationId: asId<"ReservationId">("resv-3"), shiftId: asId<"ShiftId">("shift-2") }),
      );

      const onShift = await repo.listGuestContactsForShift(SHIFT);
      expect(onShift.map((c) => String(c.reservationId)).sort()).toEqual(["resv-1", "resv-2"]);
      const r1 = onShift.find((c) => String(c.reservationId) === "resv-1")!;
      expect(r1.contactedByName).toBe("Hooper"); // the later text won
      expect(r1.contactedAt).toBe("2026-07-10T15:00:00.000Z");
    });

    it("admins: round-trip; lookup by id and by handle; upsert (DEC-092)", async () => {
      await repo.saveAdmin(admin());
      expect(await repo.getAdmin(CREW)).toEqual(admin());
      expect(await repo.getAdminByHandle("cap")).toEqual(admin());
      expect(await repo.getAdmin("no-such-id")).toBeNull();
      expect(await repo.getAdminByHandle("no-such-handle")).toBeNull();
      // Upsert by id, not a second row.
      await repo.saveAdmin(admin({ name: "Captain Ahab" }));
      expect((await repo.getAdmin(CREW))!.name).toBe("Captain Ahab");
      expect(await repo.listAdmins()).toHaveLength(1);
    });

    it("admins: deactivation round-trips the flag + timestamp (the revoke lever)", async () => {
      await repo.saveAdmin(admin());
      expect((await repo.getAdmin(CREW))!.active).toBe(true);
      await repo.saveAdmin(
        admin({ active: false, deactivatedAt: "2026-07-02T09:00:00.000Z" }),
      );
      const got = (await repo.getAdmin(CREW))!;
      expect(got.active).toBe(false);
      expect(got.deactivatedAt).toBe("2026-07-02T09:00:00.000Z");
      // A revoked admin still resolves by handle (mint refuses on the active check).
      expect((await repo.getAdminByHandle("cap"))!.active).toBe(false);
    });

    it("login codes: round-trip incl. consumedAt optional; keyed by subject (DEC-081)", async () => {
      await repo.saveLoginCode(loginCode()); // not yet consumed
      const got = await repo.getLoginCode("crew", CREW);
      expect(got).toEqual(loginCode());
      expect("consumedAt" in got!).toBe(false); // omitted, not undefined
      expect(await repo.getLoginCode("crew", "no-such-crew")).toBeNull();
      // Re-request upserts the single per-subject row, not a second one.
      await repo.saveLoginCode(loginCode({ codeHash: "code-hash-2" }));
      expect((await repo.getLoginCode("crew", CREW))!.codeHash).toBe("code-hash-2");
    });

    it("consumeLoginCodeIfUnused: consumes once, no-op when already spent", async () => {
      await repo.saveLoginCode(loginCode());
      const first = await repo.consumeLoginCodeIfUnused("crew", CREW, "2026-07-01T12:05:00.000Z");
      expect(first).toBe(true);
      expect((await repo.getLoginCode("crew", CREW))!.consumedAt).toBe(
        "2026-07-01T12:05:00.000Z",
      );
      const second = await repo.consumeLoginCodeIfUnused("crew", CREW, "2026-07-01T12:09:00.000Z");
      expect(second).toBe(false);
      expect((await repo.getLoginCode("crew", CREW))!.consumedAt).toBe(
        "2026-07-01T12:05:00.000Z",
      );
    });

    it("consumeLoginCodeIfUnused: false for an absent code; exactly one of two submits wins", async () => {
      expect(
        await repo.consumeLoginCodeIfUnused("crew", "ghost", "2026-07-01T12:05:00.000Z"),
      ).toBe(false);
      await repo.saveLoginCode(loginCode());
      const [a, b] = await Promise.all([
        repo.consumeLoginCodeIfUnused("crew", CREW, "2026-07-01T12:05:00.000Z"),
        repo.consumeLoginCodeIfUnused("crew", CREW, "2026-07-01T12:05:00.000Z"),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
    });

    it("claimLoginAttempt: increments + returns codeHash/expiresAt; null when absent/consumed", async () => {
      await repo.saveLoginCode(loginCode());
      const c1 = await repo.claimLoginAttempt("crew", CREW, 5, WIDE_WINDOW, WRONG_HASH);
      expect(c1).toMatchObject({ codeHash: "code-hash-1", attempts: 1 });
      expect(c1!.expiresAt).toBe("2026-07-01T12:10:00.000Z");
      expect((await repo.claimLoginAttempt("crew", CREW, 5, WIDE_WINDOW, WRONG_HASH))!.attempts).toBe(2);
      expect((await repo.getLoginCode("crew", CREW))!.attempts).toBe(2);
      // Absent → null; consumed → null (can't guess a spent code).
      expect(await repo.claimLoginAttempt("crew", "ghost", 5, WIDE_WINDOW, WRONG_HASH)).toBeNull();
      await repo.consumeLoginCodeIfUnused("crew", CREW, "2026-07-01T12:05:00.000Z");
      expect(await repo.claimLoginAttempt("crew", CREW, 5, WIDE_WINDOW, WRONG_HASH)).toBeNull();
    });

    it("claimLoginAttempt: the cap is atomic — concurrent claims can't exceed maxAttempts (#297)", async () => {
      await repo.saveLoginCode(loginCode());
      // 10 concurrent guesses against a max of 3 → exactly 3 non-null claims.
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          repo.claimLoginAttempt("crew", CREW, 3, WIDE_WINDOW, WRONG_HASH),
        ),
      );
      expect(results.filter((r) => r !== null)).toHaveLength(3);
      const after = (await repo.getLoginCode("crew", CREW))!;
      expect(after.attempts).toBe(3);
      // The WINDOW counter must survive the same race (DEC-142). The row starts with no
      // `failedSince`, so every concurrent claim sees a stale window — and an
      // implementation that decides staleness once, outside the row lock, leaves this at
      // 1 while `attempts` correctly reads 3. That asymmetry is the whole bug, and
      // asserting only `attempts` cannot see it.
      expect(after.failedInWindow).toBe(3);
      // Once at the cap, further claims stay null.
      expect(await repo.claimLoginAttempt("crew", CREW, 3, WIDE_WINDOW, WRONG_HASH)).toBeNull();
    });

    it("claimLoginAttempt: the failure window survives the re-mint that resets attempts (DEC-142, #522)", async () => {
      // The hole this closes: `attempts` caps guesses per CODE, and a re-mint upserts the
      // row with attempts=0 — so mint/guess/mint/guess ran forever. The window counter is
      // the per-SUBJECT bound, and the only reason it works is that saveLoginCode carries
      // it forward. Both adapters must agree, since one expresses it in SQL and one in JS.
      const window = { startsAt: "2026-07-01T00:00:00.000Z", now: "2026-07-01T12:00:00.000Z", max: 3 };
      await repo.saveLoginCode(loginCode());

      expect(await repo.claimLoginAttempt("crew", CREW, 5, window, WRONG_HASH)).not.toBeNull();
      expect((await repo.getLoginCode("crew", CREW))!.failedInWindow).toBe(1);

      // Re-mint: a fresh code, attempts back to 0 — the window must NOT follow it.
      await repo.saveLoginCode(loginCode({ codeHash: "code-hash-2", attempts: 0 }));
      expect((await repo.getLoginCode("crew", CREW))!.attempts).toBe(0);
      expect((await repo.getLoginCode("crew", CREW))!.failedInWindow).toBe(1);

      // Two more failures reach max=3, and the next claim is refused despite attempts=2.
      await repo.claimLoginAttempt("crew", CREW, 5, window, WRONG_HASH);
      await repo.claimLoginAttempt("crew", CREW, 5, window, WRONG_HASH);
      expect((await repo.getLoginCode("crew", CREW))!.failedInWindow).toBe(3);
      expect(await repo.claimLoginAttempt("crew", CREW, 5, window, WRONG_HASH)).toBeNull();
      // Re-minting does not buy a way out — that WAS the exploit.
      await repo.saveLoginCode(loginCode({ codeHash: "code-hash-3", attempts: 0 }));
      expect(await repo.claimLoginAttempt("crew", CREW, 5, window, WRONG_HASH)).toBeNull();

      // A window that has aged out restarts at 1 rather than staying locked.
      const later = { startsAt: "2026-07-02T12:00:00.000Z", now: "2026-07-03T12:00:00.000Z", max: 3 };
      expect(await repo.claimLoginAttempt("crew", CREW, 5, later, WRONG_HASH)).not.toBeNull();
      const rolled = (await repo.getLoginCode("crew", CREW))!;
      expect(rolled.failedInWindow).toBe(1);
      expect(rolled.failedSince).toBe(later.now);
    });

    it("claimLoginAttempt: a CORRECT code claims past the window cap and never advances it (#801)", async () => {
      // Both adapters must agree: the window gate applies to GUESSES, not to the code itself.
      await repo.saveLoginCode(loginCode()); // codeHash "code-hash-1"
      const window = { startsAt: "2026-07-01T00:00:00.000Z", now: "2026-07-01T12:00:00.000Z", max: 2 };

      // Burn the window to the cap with wrong guesses.
      await repo.claimLoginAttempt("crew", CREW, 5, window, WRONG_HASH);
      await repo.claimLoginAttempt("crew", CREW, 5, window, WRONG_HASH);
      expect((await repo.getLoginCode("crew", CREW))!.failedInWindow).toBe(2);

      // A WRONG guess at the cap is refused — brute force stays bounded.
      expect(await repo.claimLoginAttempt("crew", CREW, 5, window, WRONG_HASH)).toBeNull();

      // The CORRECT code claims anyway, and the window counter is UNTOUCHED (a success is not a
      // failure). Before #801 this returned null and the legitimate holder got locked out.
      expect(await repo.claimLoginAttempt("crew", CREW, 5, window, "code-hash-1"))
        .toMatchObject({ codeHash: "code-hash-1" });
      expect((await repo.getLoginCode("crew", CREW))!.failedInWindow).toBe(2);
    });

    it("claimLoginAttempt: a correct code is STILL refused once attempts hit the per-code cap (#801/DEC-081)", async () => {
      await repo.saveLoginCode(loginCode()); // codeHash "code-hash-1"
      // Spend the per-code ceiling with wrong guesses (window wide open, so only attempts binds).
      for (let i = 0; i < 3; i++) await repo.claimLoginAttempt("crew", CREW, 3, WIDE_WINDOW, WRONG_HASH);
      expect((await repo.getLoginCode("crew", CREW))!.attempts).toBe(3);
      // The correct code cannot revive a code already spent on `maxAttempts` guesses.
      expect(await repo.claimLoginAttempt("crew", CREW, 3, WIDE_WINDOW, "code-hash-1")).toBeNull();
    });

    it("calendar feeds: hash-lookup round-trip; one per crew (rotate replaces); revoke + touch (DEC-098)", async () => {
      await repo.saveCalendarFeed({
        crewMemberId: CREW,
        tokenHash: "hash-1",
        createdAt: "2026-07-01T12:00:00.000Z",
      });
      // Looked up BY hash (the route's path) and by crew (the UI's existence check).
      const byHash = await repo.getCalendarFeedByTokenHash("hash-1");
      expect(byHash).toEqual({
        crewMemberId: CREW,
        tokenHash: "hash-1",
        createdAt: "2026-07-01T12:00:00.000Z",
      });
      expect("lastPolledAt" in byHash!).toBe(false); // omitted, not undefined
      expect(await repo.getCalendarFeedForCrew(CREW)).toEqual(byHash);
      expect(await repo.getCalendarFeedByTokenHash("nope")).toBeNull();

      // Rotate: a fresh mint REPLACES the single per-crew row — old hash is dead.
      await repo.saveCalendarFeed({
        crewMemberId: CREW,
        tokenHash: "hash-2",
        createdAt: "2026-07-02T12:00:00.000Z",
      });
      expect(await repo.getCalendarFeedByTokenHash("hash-1")).toBeNull();
      expect((await repo.getCalendarFeedForCrew(CREW))!.tokenHash).toBe("hash-2");

      // Touch stamps lastPolledAt (best-effort "last synced"); no-op on a dead hash.
      await repo.touchCalendarFeedPoll("hash-2", "2026-07-03T09:00:00.000Z");
      expect((await repo.getCalendarFeedForCrew(CREW))!.lastPolledAt).toBe(
        "2026-07-03T09:00:00.000Z",
      );
      await repo.touchCalendarFeedPoll("dead-hash", "2026-07-03T09:00:00.000Z"); // no throw

      // Revoke hard-deletes; a second revoke is a no-op.
      await repo.deleteCalendarFeed(CREW);
      expect(await repo.getCalendarFeedForCrew(CREW)).toBeNull();
      expect(await repo.getCalendarFeedByTokenHash("hash-2")).toBeNull();
      await repo.deleteCalendarFeed(CREW); // no throw
    });

    it("listAll enumerators feed the integrity diagnostic identically", async () => {
      // A small connected spine — both adapters must enumerate it the same way,
      // so checkIntegrity (which leans on every listAll*) returns the same verdict.
      await repo.saveRoleType(roleType());
      await repo.saveVessel(vessel());
      await repo.saveCrewMember(crew());
      await repo.saveCredential(credential());
      await repo.savePtoWindow(pto());
      await repo.saveEvent(event());
      await repo.saveReservation(reservation());
      await repo.saveShift(shift());
      await repo.saveSeat(seat({ state: "Confirmed", assignedCrewMemberId: CREW }));
      await repo.saveAsk(ask());

      const clean = await checkIntegrity(repo);
      expect(clean.ok).toBe(true);
      expect(clean.scanned.seats).toBe(1);

      // Now break a reference the DB's missing FK would never have caught.
      await repo.saveSeat(
        seat({ id: asId<"SeatId">("seat-x"), shiftId: asId<"ShiftId">("ghost") }),
      );
      const broken = await checkIntegrity(repo);
      expect(broken.ok).toBe(false);
      expect(broken.violations).toContainEqual({
        entity: "seat",
        id: "seat-x",
        ref: "shiftId",
        missingId: "ghost",
      });
    });

    it("engine pause flag: absent ⇒ running; set/clear round-trips (DEC-054)", async () => {
      // The load-bearing default: a fresh store (no row) reads as RUNNING. An
      // autonomous engine must never infer pause from an absent/cleared row.
      expect(await repo.isEnginePaused()).toBe(false);
      await repo.setEnginePaused(true, "2026-07-01T12:00:00.000Z");
      expect(await repo.isEnginePaused()).toBe(true);
      // Resuming is an explicit write back to false — both adapters agree.
      await repo.setEnginePaused(false, "2026-07-01T12:05:00.000Z");
      expect(await repo.isEnginePaused()).toBe(false);
    });

    it("self-claim confirm-gate flag: absent ⇒ false; set/clear round-trips (DEC-075)", async () => {
      // Absent row ⇒ false ⇒ auto-lock (the MVP default, mirroring engine_paused):
      // a missing row must never imply the unbuilt confirm tier is engaged.
      expect(await repo.selfClaimRequiresConfirmation()).toBe(false);
      await repo.setSelfClaimRequiresConfirmation(true, "2026-07-01T12:00:00.000Z");
      expect(await repo.selfClaimRequiresConfirmation()).toBe(true);
      await repo.setSelfClaimRequiresConfirmation(false, "2026-07-01T12:05:00.000Z");
      expect(await repo.selfClaimRequiresConfirmation()).toBe(false);
    });

    it("import runs: save + get round-trips run + items; absent → null (#128)", async () => {
      expect(await repo.getImportRun(asId<"ImportRunId">("run-1"))).toBeNull();
      await repo.saveImportRun(importRun(), importRunItems());
      const got = await repo.getImportRun(asId<"ImportRunId">("run-1"));
      expect(got).toEqual({ run: importRun(), items: importRunItems() });
      // jsonb summary survives the round-trip identically on both adapters.
      expect(got!.run.summary.unmappedResources).toEqual([
        { reason: "unknown resource xyz" },
      ]);
      // The null label (a shift item) stays null, not absent.
      expect(got!.items[1]!.label).toBeNull();
    });

    it("listImportRuns: most recent first, capped at limit (#128 Part B)", async () => {
      await repo.saveImportRun(
        importRun({ id: asId<"ImportRunId">("run-a"), ranAt: "2026-07-01T10:00:00.000Z" }),
        [],
      );
      await repo.saveImportRun(
        importRun({ id: asId<"ImportRunId">("run-c"), ranAt: "2026-07-01T12:00:00.000Z" }),
        [],
      );
      await repo.saveImportRun(
        importRun({ id: asId<"ImportRunId">("run-b"), ranAt: "2026-07-01T11:00:00.000Z" }),
        [],
      );
      const recent = await repo.listImportRuns(2);
      expect(recent.map((r) => String(r.id))).toEqual(["run-c", "run-b"]); // newest 2, desc
      expect(await repo.listImportRuns(10)).toHaveLength(3);

      // Equal ranAt → deterministic tie-break (id desc), identical on both
      // adapters — the parity this list claims to guarantee.
      await repo.saveImportRun(
        importRun({ id: asId<"ImportRunId">("run-d"), ranAt: "2026-07-01T12:00:00.000Z" }),
        [],
      );
      const tied = await repo.listImportRuns(2);
      expect(tied.map((r) => String(r.id))).toEqual(["run-d", "run-c"]); // same ts → id desc
    });

    it("reliability metadata: an absent optional stays absent across adapters", async () => {
      // structuredClone (in-memory) vs JSON round-trip (Postgres) must agree that
      // a key never set is never present on read — the parity the contract exists
      // to prove. (exactOptionalPropertyTypes makes an explicit `undefined` value
      // a type error, so absence is the only divergence worth guarding.)
      await repo.logReliabilityEvent({
        ...relEvent("rel-sparse", "ask_ignored"),
        metadata: { shiftId: SHIFT }, // no seatId, no latencyMs
      });
      const [got] = await repo.reliabilityEventsFor(CREW);
      expect(got!.metadata).toEqual({ shiftId: SHIFT });
      expect("seatId" in got!.metadata).toBe(false);
      expect("latencyMs" in got!.metadata).toBe(false);
    });

    it("threads: round-trip incl. null scopeRef; upsert updates (#111)", async () => {
      expect(await repo.getThread(THREAD)).toBeNull();
      await repo.saveThread(thread());
      const got = await repo.getThread(THREAD);
      expect(got).toEqual(thread());
      expect(got!.scopeRef).toBeNull(); // null, not absent — matches the `label` posture
      // A cohort thread carries its day in scopeRef; upsert by id, not a second row.
      await repo.saveThread(thread({ kind: "cohort", scopeRef: "2026-07-04" }));
      expect(await repo.getThread(THREAD)).toMatchObject({
        kind: "cohort",
        scopeRef: "2026-07-04",
      });
    });

    it("participants: DM membership persists + listForThread is scoped (#111, DEC-051)", async () => {
      await repo.saveParticipant(participant());
      await repo.saveParticipant(
        participant({ id: asId<"ParticipantId">("part-2"), crewMemberId: CREW_B }),
      );
      const members = await repo.listParticipantsForThread(THREAD);
      expect(members.map((p) => String(p.crewMemberId)).sort()).toEqual([
        "crew-a",
        "crew-b",
      ]);
      // A thread with no persisted participants → empty (the derived kinds' shape).
      expect(
        await repo.listParticipantsForThread(asId<"ThreadId">("thread-none")),
      ).toEqual([]);
    });

    it("messages: listForThread is chronological, id-broken on ties, thread-scoped (#111)", async () => {
      await repo.saveMessage(
        message({ id: asId<"MessageId">("m-b"), createdAt: "2026-07-01T12:00:02.000Z", body: "second" }),
      );
      await repo.saveMessage(
        message({ id: asId<"MessageId">("m-a"), createdAt: "2026-07-01T12:00:01.000Z", body: "first" }),
      );
      // equal timestamp → deterministic id tie-break, identical on both adapters.
      await repo.saveMessage(
        message({ id: asId<"MessageId">("m-c"), createdAt: "2026-07-01T12:00:02.000Z", body: "third" }),
      );
      // operator/office sender round-trips alongside crew — posts as crew-eric-stoffer
      // with the canonical "admin" kind (DEC-058 / DEC-030 §7; DEC-052: operators
      // post too).
      await repo.saveMessage(
        message({
          id: asId<"MessageId">("m-op"),
          senderId: "crew-eric-stoffer",
          senderKind: "admin",
          createdAt: "2026-07-01T12:00:03.000Z",
          body: "op note",
        }),
      );
      // a message in another thread must not leak in.
      await repo.saveMessage(
        message({ id: asId<"MessageId">("m-other"), threadId: asId<"ThreadId">("thread-2"), body: "elsewhere" }),
      );
      const msgs = await repo.listMessagesForThread(THREAD);
      expect(msgs.map((m) => m.body)).toEqual(["first", "second", "third", "op note"]);
      expect(msgs.at(-1)!.senderKind).toBe("admin");
    });

    it("messages: priority round-trips — false and true both persist (#116, 0010)", async () => {
      await repo.saveMessage(message({ id: asId<"MessageId">("m-normal"), body: "chatter" }));
      await repo.saveMessage(
        message({
          id: asId<"MessageId">("m-urgent"),
          body: "dock moved",
          priority: true,
          createdAt: "2026-07-01T12:00:05.000Z",
        }),
      );
      const byId = new Map(
        (await repo.listMessagesForThread(THREAD)).map((m) => [String(m.id), m]),
      );
      expect(byId.get("m-normal")!.priority).toBe(false);
      expect(byId.get("m-urgent")!.priority).toBe(true);
    });

    it("listThreadsWithMessages: only threads that have messages, id-sorted (#167)", async () => {
      await repo.saveThread(thread({ id: asId<"ThreadId">("thread-b") }));
      await repo.saveThread(thread({ id: asId<"ThreadId">("thread-a") }));
      await repo.saveThread(thread({ id: asId<"ThreadId">("thread-quiet") })); // no messages
      await repo.saveMessage(message({ id: asId<"MessageId">("mm-b"), threadId: asId<"ThreadId">("thread-b") }));
      await repo.saveMessage(message({ id: asId<"MessageId">("mm-a"), threadId: asId<"ThreadId">("thread-a") }));
      const ids = (await repo.listThreadsWithMessages()).map((t) => String(t.id));
      expect(ids).toEqual(["thread-a", "thread-b"]); // quiet excluded, id-sorted
    });

    it("listDmThreadsForCrew: my DMs only, id-sorted; derived kinds + others' DMs excluded (#117, DEC-071)", async () => {
      // Two DMs I'm in (id order deliberately reversed on save).
      const dmY = asId<"ThreadId">("thread-dm-y");
      const dmX = asId<"ThreadId">("thread-dm-x");
      await repo.saveThread(thread({ id: dmY, kind: "dm" }));
      await repo.saveThread(thread({ id: dmX, kind: "dm" }));
      await repo.saveParticipant(participant({ id: asId<"ParticipantId">("p-y"), threadId: dmY }));
      await repo.saveParticipant(participant({ id: asId<"ParticipantId">("p-x"), threadId: dmX }));
      // A DM between two OTHER people — I'm not a participant.
      const dmOther = asId<"ThreadId">("thread-dm-other");
      await repo.saveThread(thread({ id: dmOther, kind: "dm" }));
      await repo.saveParticipant(
        participant({ id: asId<"ParticipantId">("p-o1"), threadId: dmOther, crewMemberId: CREW_B }),
      );
      // A derived-kind thread is never a DM even if a stray row pointed at it.
      await repo.saveThread(thread({ id: asId<"ThreadId">("thread-cohort"), kind: "cohort", scopeRef: "2026-07-04" }));

      const mine = (await repo.listDmThreadsForCrew(CREW)).map((t) => String(t.id));
      expect(mine).toEqual(["thread-dm-x", "thread-dm-y"]); // id-sorted; others' DM + cohort excluded
      expect((await repo.listDmThreadsForCrew(CREW)).every((t) => t.kind === "dm")).toBe(true);
    });

    describe("doorbell read/notify state (#116, DEC-069)", () => {
      const A: Subject = { kind: "crew", id: "crew-a" };
      const B: Subject = { kind: "crew", id: "crew-b" };
      const RA = "2026-07-01T12:00:00.000Z";
      const NA = "2026-07-01T12:05:00.000Z";

      it("records then reads last-read / last-rang, keyed by subjectKey", async () => {
        await repo.recordRead(THREAD, A, RA);
        await repo.recordNotification(THREAD, A, NA);
        expect((await repo.readStateForThread(THREAD)).get(subjectKey(A))).toBe(RA);
        expect((await repo.notifyStateForThread(THREAD)).get(subjectKey(A))).toBe(NA);
      });

      it("upsert is latest-wins (one mark per (subject,thread))", async () => {
        await repo.recordNotification(THREAD, A, RA);
        await repo.recordNotification(THREAD, A, NA);
        const m = await repo.notifyStateForThread(THREAD);
        expect(m.get(subjectKey(A))).toBe(NA);
        expect(m.size).toBe(1);
      });

      it("a never-recorded subject is omitted (decider reads absent → null → rings)", async () => {
        await repo.recordRead(THREAD, A, RA);
        const m = await repo.readStateForThread(THREAD);
        expect(m.has(subjectKey(A))).toBe(true);
        expect(m.has(subjectKey(B))).toBe(false);
        expect(m.size).toBe(1);
      });

      it("state is thread-scoped — a mark in one thread never leaks to another", async () => {
        const OTHER = asId<"ThreadId">("thread-2");
        await repo.recordRead(THREAD, A, RA);
        await repo.recordRead(OTHER, A, NA);
        expect((await repo.readStateForThread(THREAD)).get(subjectKey(A))).toBe(RA);
        expect((await repo.readStateForThread(OTHER)).get(subjectKey(A))).toBe(NA);
      });

      it("read and notify are independent stores for the same (subject,thread)", async () => {
        await repo.recordRead(THREAD, A, RA);
        expect((await repo.notifyStateForThread(THREAD)).has(subjectKey(A))).toBe(false);
      });

      it("the composite key separates the same id across kinds (DEC-058)", async () => {
        const crewShared: Subject = { kind: "crew", id: "shared" };
        const adminShared: Subject = { kind: "admin", id: "shared" };
        await repo.recordNotification(THREAD, crewShared, RA);
        await repo.recordNotification(THREAD, adminShared, NA);
        const m = await repo.notifyStateForThread(THREAD);
        expect(m.get(subjectKey(crewShared))).toBe(RA);
        expect(m.get(subjectKey(adminShared))).toBe(NA);
        expect(m.size).toBe(2);
      });

      it("an unwritten thread → empty maps", async () => {
        const empty = asId<"ThreadId">("thread-empty");
        expect((await repo.readStateForThread(empty)).size).toBe(0);
        expect((await repo.notifyStateForThread(empty)).size).toBe(0);
      });
    });

    // ── The reservation trail (issue #1047) ────────────────────────────────────
    //
    // Append-only. The interesting cases are all about what a row is allowed NOT to
    // have: both keys are optional, neither is a foreign key, and a row that names a
    // reservation which does not exist must be accepted by both adapters. That is not
    // laxness — it is the whole reason the table has no FK. An audit row has to
    // outlive its subject, and §2.8.8's future reaper is the one thing that will
    // delete a `pending` row out from under it.
    describe("reservation trail", () => {
      const RESERVATION = asId<"ReservationId">("resv-1");
      const trail = (over: Partial<TrailEvent> = {}): TrailEvent => ({
        id: asId<"TrailEventId">("trail-1"),
        actorKind: "engine",
        type: "auto_refunded",
        timestamp: "2026-09-20T12:00:00.000Z",
        metadata: {},
        ...over,
      });

      it("append + list round-trips every optional, absent and present", async () => {
        const bare = trail();
        const full = trail({
          id: asId<"TrailEventId">("trail-2"),
          reservationId: RESERVATION,
          paymentIntentId: asId<"PaymentIntentId">("pi_abc"),
          actorKind: "admin",
          actorId: "crew-9",
          type: "refund_issued_by_operator",
          timestamp: "2026-09-20T13:00:00.000Z",
          metadata: { quotedCents: 5000, actualCents: 7500, reason: "goodwill" },
        });
        await repo.appendTrailEvent(bare);
        await repo.appendTrailEvent(full);

        const rows = await repo.listTrailEvents();
        expect(rows).toHaveLength(2);
        expect(rows.find((r) => r.id === bare.id)).toEqual(bare);
        expect(rows.find((r) => r.id === full.id)).toEqual(full);
      });

      it("accepts a row naming a reservation that does not exist — no FK, deliberately", async () => {
        // The failure this prevents: the §2.8.8 reaper deletes a lapsed `pending` row,
        // and a restrict FK blocks it while a cascade destroys the record that made
        // deleting safe. Both adapters must accept the dangling reference.
        const ghost = trail({
          reservationId: asId<"ReservationId">("res-never-written"),
          type: "checkout_details_changed",
        });
        await repo.appendTrailEvent(ghost);
        expect(await repo.listTrailEvents()).toEqual([ghost]);
      });

      it("accepts a row with NEITHER key — money with no booking, and the slot events", async () => {
        const unmatched = trail({ type: "charge_unmatched", actorKind: "stripe" });
        await repo.appendTrailEvent(unmatched);
        expect(await repo.listTrailEvents()).toEqual([unmatched]);
      });

      it("is append-only: re-appending the same id does not mutate the first row", async () => {
        // No upsert. A trail that can be rewritten is not a trail, and the emitters
        // run on at-least-once delivery paths (Stripe redelivers), so this WILL happen.
        await repo.appendTrailEvent(trail({ metadata: { reason: "first" } }));
        await repo.appendTrailEvent(trail({ metadata: { reason: "second" } }));
        const rows = await repo.listTrailEvents();
        expect(rows).toHaveLength(1);
        expect(rows[0]?.metadata.reason).toBe("first");
      });

      it("lists newest first, across rows with and without a reservation", async () => {
        await repo.appendTrailEvent(trail({ id: asId<"TrailEventId">("t-old"), timestamp: "2026-09-20T10:00:00.000Z" }));
        await repo.appendTrailEvent(
          trail({
            id: asId<"TrailEventId">("t-new"),
            timestamp: "2026-09-20T11:00:00.000Z",
            reservationId: RESERVATION,
            type: "link_reissued",
            actorKind: "admin",
          }),
        );
        expect((await repo.listTrailEvents()).map((r) => r.id)).toEqual(["t-new", "t-old"]);
      });

      it("breaks a timestamp tie by insertion order, newest appended first", async () => {
        // The two adapters reach this by different routes — in-memory by a stable sort
        // over a reversed array, Postgres by `seq desc` — and until this case existed
        // that agreement was a claim in two comments rather than a fact. Ties are not
        // exotic here: several emitters fire from one webhook handler, and `Date`
        // resolution is milliseconds. Issue #1048's union read orders across four
        // sources and will lean on this.
        const at = "2026-09-20T12:00:00.000Z";
        await repo.appendTrailEvent(trail({ id: asId<"TrailEventId">("tie-1"), timestamp: at }));
        await repo.appendTrailEvent(trail({ id: asId<"TrailEventId">("tie-2"), timestamp: at }));
        await repo.appendTrailEvent(trail({ id: asId<"TrailEventId">("tie-3"), timestamp: at }));
        expect((await repo.listTrailEvents()).map((r) => r.id)).toEqual(["tie-3", "tie-2", "tie-1"]);
      });

      it("the integrity tripwire ignores it — an append-only log may dangle", async () => {
        // `src/admin/integrity.ts` is an opt-in walk over named aggregates and already
        // excludes append-only logs by policy. A new table is invisible to it by
        // default; this pins that, so nobody "fixes" the trail into the orphan report.
        await repo.appendTrailEvent(trail({ reservationId: asId<"ReservationId">("res-gone") }));
        const report = await checkIntegrity(repo);
        expect(JSON.stringify(report)).not.toContain("res-gone");
      });

      // ── listTrailEventsFor: the union read's input (issue #1048) ────────────
      describe("listTrailEventsFor", () => {
        it("matches on EITHER key, because the table has two on purpose", async () => {
          const byRes = trail({ id: asId<"TrailEventId">("t-res"), reservationId: RESERVATION });
          const byIntent = trail({
            id: asId<"TrailEventId">("t-pi"),
            paymentIntentId: asId<"PaymentIntentId">("pi_mine"),
            timestamp: "2026-09-20T13:00:00.000Z",
          });
          const stranger = trail({
            id: asId<"TrailEventId">("t-other"),
            reservationId: asId<"ReservationId">("resv-other"),
          });
          for (const e of [byRes, byIntent, stranger]) await repo.appendTrailEvent(e);

          const rows = await repo.listTrailEventsFor(RESERVATION, ["pi_mine"]);
          expect(rows.map((r) => r.id)).toEqual(["t-res", "t-pi"]);
        });

        it("returns OLDEST first — the opposite of listTrailEvents, deliberately", async () => {
          // A per-booking history reads as a story and runs forwards; the unfiltered list is a
          // feed and runs backwards. Both adapters have to agree on which is which or issue
          // #1048's union comes out reversed on one of them.
          await repo.appendTrailEvent(
            trail({ id: asId<"TrailEventId">("t-late"), reservationId: RESERVATION, timestamp: "2026-09-20T15:00:00.000Z" }),
          );
          await repo.appendTrailEvent(
            trail({ id: asId<"TrailEventId">("t-early"), reservationId: RESERVATION, timestamp: "2026-09-20T09:00:00.000Z" }),
          );
          expect((await repo.listTrailEventsFor(RESERVATION, [])).map((r) => r.id)).toEqual([
            "t-early",
            "t-late",
          ]);
        });

        it("breaks a tie by insertion order, oldest appended first", async () => {
          // The mirror of the `listTrailEvents` tie case above. Same instant, opposite
          // direction — in-memory by a stable ascending sort, Postgres by `seq asc`.
          const at = "2026-09-20T12:00:00.000Z";
          for (const id of ["tie-a", "tie-b", "tie-c"]) {
            await repo.appendTrailEvent(
              trail({ id: asId<"TrailEventId">(id), reservationId: RESERVATION, timestamp: at }),
            );
          }
          expect((await repo.listTrailEventsFor(RESERVATION, [])).map((r) => r.id)).toEqual([
            "tie-a",
            "tie-b",
            "tie-c",
          ]);
        });

        it("an empty intent list is legal and matches nothing extra", async () => {
          // A booking that never minted an intent — an imported row, an admin booking — must
          // not error, and must not accidentally match every row whose intent key is null.
          await repo.appendTrailEvent(trail({ id: asId<"TrailEventId">("t-bare") })); // no keys at all
          await repo.appendTrailEvent(trail({ id: asId<"TrailEventId">("t-ours"), reservationId: RESERVATION }));
          expect((await repo.listTrailEventsFor(RESERVATION, [])).map((r) => r.id)).toEqual(["t-ours"]);
        });
      });
    });

    // ── The union read's other two inputs (issue #1048) ──────────────────────
    describe("per-reservation reads the union read needs", () => {
      const RES_A = asId<"ReservationId">("resv-union-a");

      /**
       * **This method is the right KEY, not a new capability — and the Postgres adapter is what
       * made me say so.**
       *
       * The first version of this case seeded a gratuity against a reservation that did not
       * exist, to dramatise "a tip on a row with no event". It passed in-memory and failed here
       * on `gratuity_reservation_id_fkey` — the DEC-131 asymmetry that #613 was written about:
       * the double is a `Map.set` with no referential integrity, so a unit test can pass against
       * a state production cannot hold.
       *
       * Forced to seed real parents, the premise fell over too. `gratuity.event_id` is FK'd, so
       * every gratuity names a real event; `saveGratuity` only runs on the booked path; and a
       * cancel leaves `reservation.eventId` in place. **So there is no gratuity today whose
       * reservation has no event, and `listGratuitiesForEvent` would in fact have answered.**
       *
       * The method stays because it keys on the thing the question is about. `Gratuity.
       * reservationId` is the direct link; the event is a proxy that happens to be 1:1 right now
       * (one whole-boat event, one booking) and stops being one the day that changes. The union
       * read also has to work for `pending` rows, where a caller cannot even form the event key —
       * `eventIdOfBooked` refuses a row that is not booked.
       */
      it("listGratuitiesForReservation keys on the BOOKING, and isolates it from its neighbours", async () => {
        await repo.saveEvent(event());
        await repo.saveReservation(reservation({ id: RES_A }));
        await repo.saveReservation(reservation({ id: asId<"ReservationId">("resv-union-b") }));
        await repo.saveGratuity({
          id: asId<"GratuityId">("grat-union-1"),
          eventId: EVENT,
          reservationId: RES_A,
          kind: "pre",
          amountCents: 5000,
          createdAt: "2026-09-20T10:00:00.000Z",
        });
        await repo.saveGratuity({
          id: asId<"GratuityId">("grat-union-2"),
          eventId: EVENT,
          reservationId: asId<"ReservationId">("resv-union-b"),
          kind: "post",
          amountCents: 100,
          createdAt: "2026-09-20T11:00:00.000Z",
        });

        // Both tips sit on ONE event, so the event key cannot tell them apart and the booking
        // key can. That is the whole difference, stated as a case.
        expect((await repo.listGratuitiesForEvent(EVENT)).map((g) => String(g.id)).sort()).toEqual([
          "grat-union-1",
          "grat-union-2",
        ]);
        expect((await repo.listGratuitiesForReservation(RES_A)).map((g) => String(g.id))).toEqual([
          "grat-union-1",
        ]);
      });

      it("listImportItemsForRef carries the RUN's clock, because the item has none", async () => {
        // `import_run_items` has no timestamp column (0007_import_audit.sql). Returning the
        // item without `ranAt` would leave the caller with a fact and no way to date it — so
        // the join is part of the method rather than a step someone remembers.
        await repo.saveImportRun(
          { ...importRun(), id: asId<"ImportRunId">("run-early"), ranAt: "2026-09-01T00:00:00.000Z" },
          [
            {
              id: asId<"ImportRunItemId">("run-early-item-0001"),
              runId: asId<"ImportRunId">("run-early"),
              kind: "reservation_added",
              refId: String(RES_A),
              label: "Mary",
            },
          ],
        );
        await repo.saveImportRun(
          { ...importRun(), id: asId<"ImportRunId">("run-late"), ranAt: "2026-09-05T00:00:00.000Z" },
          [
            {
              id: asId<"ImportRunItemId">("run-late-item-0001"),
              runId: asId<"ImportRunId">("run-late"),
              kind: "reservation_cancelled",
              refId: String(RES_A),
              label: "Mary",
            },
            {
              id: asId<"ImportRunItemId">("run-late-item-0002"),
              runId: asId<"ImportRunId">("run-late"),
              kind: "reservation_added",
              refId: "resv-somebody-else",
              label: "Other",
            },
          ],
        );

        const rows = await repo.listImportItemsForRef(String(RES_A));
        // Oldest run first, only this reservation's items, each carrying its run's clock.
        expect(rows).toEqual([
          { kind: "reservation_added", runId: "run-early", ranAt: "2026-09-01T00:00:00.000Z", label: "Mary" },
          { kind: "reservation_cancelled", runId: "run-late", ranAt: "2026-09-05T00:00:00.000Z", label: "Mary" },
        ]);
      });

      it("listImportItemsForRef is empty for a booking no import ever touched", async () => {
        expect(await repo.listImportItemsForRef("resv-never-imported")).toEqual([]);
      });
    });
  });
}
