/**
 * The repository port (DEC-013).
 *
 * The domain core talks to persistence only through this interface. M0–M3 run
 * against a throwaway in-memory adapter; the durable adapter (SQLite, then the
 * M4 web DB) is swapped in behind this port without touching the core.
 *
 * Deliberately thin: per-aggregate save/get/list plus an append-only reliability
 * log. No querying DSL, no transactions, no unit-of-work — those arrive (if ever)
 * with a real database, not speculatively here.
 */

import type {
  AddOn,
  Admin,
  Ask,
  AuthSubjectKind,
  BalanceChargeAttempt,
  Block,
  BookingCode,
  CalendarFeed,
  CancelledBy,
  Gratuity,
  GustoIdentity,
  Location,
  Offering,
  NewRefundRecord,
  Payment,
  RefundLeg,
  RefundRecord,
  Credential,
  CrewMember,
  CrewStatus,
  Customer,
  Event,
  LoginCode,
  SmsConsent,
  GuestContact,
  PtoWindow,
  TimePunch,
  TimePunchEdit,
  Reservation,
  RoleType,
  Seat,
  Shift,
  Subject,
  Vessel,
  VesselDay,
} from "../domain/entities.js";
import type {
  AddOnId,
  AskId,
  BlockId,
  CustomerId,
  LocationId,
  OfferingId,
  CredentialId,
  CrewMemberId,
  EventId,
  PaymentId,
  PtoWindowId,
  RefundRecordId,
  ReservationId,
  RoleTypeId,
  SeatId,
  ShiftId,
  TenantId,
  TimePunchId,
  VesselId,
} from "../domain/ids.js";
import type { ReliabilityEvent } from "../domain/reliability.js";
import type { AuditEvent } from "../domain/audit.js";
import type { TrailEvent } from "../domain/reservation-trail.js";
import type { SeatState } from "../domain/states.js";
import type { ImportItemAtRun, ImportRun, ImportRunItem } from "../import/import-audit.js";
import type { ImportRunId } from "../domain/ids.js";
import type { Message, Participant, Thread } from "../messaging/entities.js";
import type { CanonicalPhone } from "../customers/identity.js";
import type { PaymentConfig } from "../reservations/payment-config.js";
import type { ConfirmPatch } from "../reservations/write-booking.js";
import type { ThreadId } from "../domain/ids.js";
import type { GuestId, WaiverTemplateId } from "../domain/ids.js";
import type {
  CheckInConfig,
  CountedAboveCheckedIn,
  DepartureCount,
  Guest,
  TripLink,
  WaiverReminder,
  WaiverTemplate,
} from "../checkin/entities.js";
import type { RateLimitRefusal } from "../rate-limit/entities.js";

/**
 * The rolling per-subject failure bound applied on top of the per-code attempt cap
 * (DEC-142, #522 sweep 2).
 *
 * `startsAt` is the window's left edge — failures stamped before it are aged out and the
 * window restarts. Comparison is lexicographic on ISO-8601 UTC text, which is ordering-
 * correct given every timestamp in this schema is written by `toISOString()` (house style:
 * ISO as `text`, verbatim round-trip, parity with the in-memory double).
 */
export interface FailureWindow {
  /** ISO-8601 UTC. Failures stamped before this are discarded and the window restarts. */
  startsAt: string;
  /** ISO-8601 UTC — "now", stamped as the new window's start when one opens. */
  now: string;
  /** Failures allowed inside the window before claims are refused. */
  max: number;
}

export interface Repository {
  // ── Role types (tenant config — DEC-ROLE-1) ───────────────────────────────
  saveRoleType(roleType: RoleType): Promise<void>;
  getRoleType(id: RoleTypeId): Promise<RoleType | null>;
  /** All role types a tenant has defined — the set seat derivation resolves against. */
  listRoleTypes(tenantId: TenantId): Promise<RoleType[]>;
  /** Every role type, all tenants — the integrity diagnostic's parent set. */
  listAllRoleTypes(): Promise<RoleType[]>;

  // ── Vessels ──────────────────────────────────────────────────────────────
  saveVessel(vessel: Vessel): Promise<void>;
  getVessel(id: VesselId): Promise<Vessel | null>;
  listVessels(): Promise<Vessel[]>;

  // ── Add-ons (first-class sellable extras — #491) ───────────────────────────
  // A twin to Vessels/Locations: edited once at /admin/add-ons, attached to offerings
  // by id (`Offering.addOnIds`). `required` + `active` are the add-on's own globals.
  saveAddOn(addOn: AddOn): Promise<void>;
  getAddOn(id: AddOnId): Promise<AddOn | null>;
  listAddOns(): Promise<AddOn[]>;

  // ── Customers (contact records — 12.12b, DEC-132) ──────────────────────────
  // Identity is the canonical E.164 phone (UNIQUE in Postgres); the PK is a surrogate.
  saveCustomer(customer: Customer): Promise<void>;
  getCustomer(id: CustomerId): Promise<Customer | null>;
  getCustomerByPhone(phoneE164: string): Promise<Customer | null>;
  getCustomerByCode(displayCode: string): Promise<Customer | null>;
  listCustomers(): Promise<Customer[]>;
  /**
   * Get-or-create by canonical phone — the ONE sanctioned way a customer comes into being at
   * booking time. Returns the existing customer when the phone is already known, otherwise
   * inserts `candidate`. **The uniqueness race is settled by the database**, not by a
   * read-then-write in the caller: two first-time bookings from the same phone in the same
   * instant would both see "no customer" and both insert. Same shape as
   * `bookPendingIfHullFree` — a constraint the caller must react to is exposed through the
   * port as a typed result, never as a raw driver error (DEC-131).
   *
   * `created` tells the caller which branch won; the backfill and the contract tests assert it.
   */
  getOrCreateCustomerByPhone(
    candidate: Customer,
  ): Promise<{ customer: Customer; created: boolean }>;
  /** A customer's bookings — the detail pane's history list. */
  listReservationsForCustomer(id: CustomerId): Promise<Reservation[]>;

  // ── Booking codes (the customer manage credential — #741, DEC-154) ─────────
  /**
   * Insert a freshly minted code. **Throws on a duplicate `code`** rather than upserting: the
   * caller (`ensureBookingCode`) retries with a new mint, and an upsert would silently hand one
   * customer's link to another booking. The PK is the uniqueness arbiter (DEC-131).
   */
  saveBookingCode(row: BookingCode): Promise<void>;
  /** Resolve a presented code. Returns revoked/expired rows too — the CALLER decides what to
   *  render, because "replaced" and "never existed" are different answers to the customer. */
  getBookingCode(code: string): Promise<BookingCode | null>;
  /** Every code ever minted for a reservation, newest first. Reissue reads this to revoke the
   *  predecessors; the operator pane reads it to know whether a live link exists. */
  listBookingCodesForReservation(id: ReservationId): Promise<BookingCode[]>;
  /** Kill one code. Idempotent, and it never re-stamps an already-revoked row — the first
   *  revocation is the one that happened. A missing code is a no-op, not an error. */
  revokeBookingCode(code: string, atIso: string): Promise<void>;

  // ── Crew ───────────────────────────────────────────────────────────────────
  saveCrewMember(crew: CrewMember): Promise<void>;
  getCrewMember(id: CrewMemberId): Promise<CrewMember | null>;
  listCrewMembers(): Promise<CrewMember[]>;
  /**
   * Break-glass contact fix (DEC-094): a TARGETED update of only the passed
   * columns, so a concurrent engine/cockpit write to reliability/status/ratings
   * isn't clobbered by a whole-row read-modify-write (crew_members is written
   * live, unlike the admins table). A key present updates it (`email: null`
   * clears); an omitted key is left untouched. Returns the updated record, or
   * null if no crew member has that id.
   */
  updateCrewContact(
    id: CrewMemberId,
    fields: { name?: string; phone?: string; email?: string | null },
  ): Promise<CrewMember | null>;
  /** Flip active↔inactive (enable/disable) — a targeted status UPDATE, same
   *  lost-update safety as {@link updateCrewContact}. Null if id is unknown. */
  setCrewStatus(id: CrewMemberId, status: CrewStatus): Promise<CrewMember | null>;
  /** Replace the recurring weekday-off set (#411, DEC-119) — a targeted UPDATE of
   *  `weekdays_off` only, same lost-update safety as {@link updateCrewContact}.
   *  Mon=0…Sun=6; `[]` clears. Null if id is unknown. */
  updateCrewWeekdaysOff(
    id: CrewMemberId,
    weekdaysOff: number[],
  ): Promise<CrewMember | null>;
  /** Set the crew member's Gusto payroll identity (DEC-124, 12.3b) — a targeted UPDATE of
   *  `gusto` only, same lost-update safety as {@link updateCrewContact}. Null if id unknown. */
  updateCrewGusto(
    id: CrewMemberId,
    gusto: GustoIdentity,
  ): Promise<CrewMember | null>;
  /** Onboard a crew member + their gating credential ATOMICALLY (DEC-094/044).
   *  A half-write (member saved, credential lost) would strand an active crew
   *  record with no MMC — eligible for nothing, and blocked from re-adding by
   *  the id-unique guard. Both land, or neither does. */
  addCrewMemberWithCredential(member: CrewMember, credential: Credential): Promise<void>;

  // ── Credentials (1:n per crew member — SPEC §2.1) ──────────────────────────
  saveCredential(credential: Credential): Promise<void>;
  getCredential(id: CredentialId): Promise<Credential | null>;
  /** All credential rows for one crew member — the set the oracle date-checks. */
  listCredentialsForCrew(crewMemberId: CrewMemberId): Promise<Credential[]>;
  /** Every credential row — the integrity diagnostic's orphan scan. */
  listAllCredentials(): Promise<Credential[]>;
  /** Remove a credential row (SPEC §2.1 action). */
  removeCredential(id: CredentialId): Promise<void>;

  // ── PTO windows (1:n per crew member — SPEC §2.1, DEC-009) ─────────────────
  // Suppression-only by design (DEC-009): a window means "unavailable"; absence
  // means available. The oracle's "not on PTO" crew rule (§1.3) reads these.
  savePtoWindow(window: PtoWindow): Promise<void>;
  /** All PTO windows for one crew member — the set the oracle date-checks. */
  listPtoWindowsForCrew(crewMemberId: CrewMemberId): Promise<PtoWindow[]>;
  /** Every PTO window — the integrity diagnostic's orphan scan. */
  listAllPtoWindows(): Promise<PtoWindow[]>;
  /** Delete one PTO window — the add/remove surfaces (#332). Mirrors
   *  {@link removeCredential}: idempotent, no-op if the id is already gone. */
  removePtoWindow(id: PtoWindowId): Promise<void>;

  // ── Time punches (SPEC §2.9) ───────────────────────────────────────────────
  // Hours for payroll. Instants, not wall clock — see `TimePunch`.
  /** Insert or update by id. */
  saveTimePunch(punch: TimePunch): Promise<void>;
  getTimePunch(id: TimePunchId): Promise<TimePunch | null>;
  /**
   * The crew member's open punch (`outAt is null`), or null. **At most one can
   * exist** — a partial unique index enforces it in Postgres (§2.9.4), so this
   * returning a single value is a guarantee, not a `[0]` convenience.
   *
   * **Never memoize this** (`memoizing-repo.ts`): it changes on write inside a
   * single request — clock in, then read back. The allowlist is opt-in, so this
   * needs no change there; it needs to *stay* off it.
   */
  getOpenPunchForCrew(crewMemberId: CrewMemberId): Promise<TimePunch | null>;
  /** One crew member's punches, newest first — the `/crew/time` list (13.2). */
  listTimePunchesForCrew(crewMemberId: CrewMemberId): Promise<TimePunch[]>;
  /**
   * Every punch whose `inAt` falls in `[fromInstant, toInstant)` — the pay-period
   * query behind the hours report (13.4). **Half-open on purpose:** the caller
   * converts vessel-local period bounds to instants via `zonedWallClockToInstant`,
   * and an inclusive upper bound would double-count midnight.
   */
  listTimePunchesBetween(fromInstant: string, toInstant: string): Promise<TimePunch[]>;
  /** Every punch — the integrity diagnostic's orphan scan (#584). It exists because
   *  `shift_id` is deliberately un-FK'd (§2.9.2), so nothing else would catch a tag
   *  pointing at a reformed shift. */
  listAllTimePunches(): Promise<TimePunch[]>;
  /** Real deletion — the admin repair bench (13.3). Idempotent, like
   *  {@link removePtoWindow}: no-op if the id is already gone. */
  removeTimePunch(id: TimePunchId): Promise<void>;

  // ── Time-punch edit trail (#635, SPEC §2.9.8) ──────────────────────────────
  // Append-only. Never updated, never deleted — a punch's hours can be corrected;
  // what was done to it cannot be. Survives the punch it describes (a `deleted` row
  // is the only remaining evidence those hours ever existed).
  appendTimePunchEdit(edit: TimePunchEdit): Promise<void>;
  /** One punch's history, oldest first — the order it happened in. */
  listTimePunchEdits(timePunchId: TimePunchId): Promise<TimePunchEdit[]>;

  // ── Reservation catalog (DEC-123/125) ──────────────────────────────────────
  // Read by the virtual-availability model (`deriveVirtualAvailability`). The bare
  // persistence WRITES (save*/remove*) landed in 12.1a because the booking path can't
  // run or be tested without seedable offerings/blocks; the admin UI + validation still
  // land with each entity's own task (offerings 12.8, locations 12.9, blocks 12.10).
  listOfferings(): Promise<Offering[]>;
  getOffering(id: OfferingId): Promise<Offering | null>;
  saveOffering(offering: Offering): Promise<void>;
  listLocations(): Promise<Location[]>;
  getLocation(id: LocationId): Promise<Location | null>;
  saveLocation(location: Location): Promise<void>;
  /** Every availability block (location / vessel / vessel-hold) — the deriver's
   *  subtraction set. */
  listBlocks(): Promise<Block[]>;
  saveBlock(block: Block): Promise<void>;
  /** Remove a block — idempotent no-op if the id is already gone. */
  removeBlock(id: BlockId): Promise<void>;

  // ── Events ─────────────────────────────────────────────────────────────────
  saveEvent(event: Event): Promise<void>;
  getEvent(id: EventId): Promise<Event | null>;
  listEvents(): Promise<Event[]>;
  /**
   * Every event on the named vessel-days, **both statuses** (#999).
   *
   * **Cancelled ones are load-bearing, not thoroughness.** A vessel-day whose every event has
   * cancelled must still be visited so its shift derives to `Cancelled`; a read that filtered to
   * `scheduled` would leave a dead shift live on the board with nothing to correct it.
   *
   * **An empty `days` returns nothing, never everything.** That default is the whole safety
   * property of a scoped formation run: a caller with nothing to form must form nothing, not
   * sweep the fleet.
   *
   * Keyed like `listTimePunchesBetween` below — the engine asks for the slice it is acting on,
   * rather than reading the world and filtering in memory.
   */
  listEventsForVesselDays(days: readonly VesselDay[]): Promise<Event[]>;
  /**
   * The vessel-days a repair pass must cover (#999) — a union of two halves that answer different
   * questions:
   *
   * - **Events dated in `[fromDate, toDate]`.** The forward-looking half: days that have trips.
   * - **Every vessel-day holding a shift that is not `Completed` or `Cancelled`**, with no lower
   *   date bound at all.
   *
   * The second half is not belt-and-braces. Bound the repair pass by date alone and a vessel-day
   * that goes bad and then ages past the window is never repaired — the window moves on, and the
   * breakage becomes permanent at the moment it stops being reported. The unbounded half is
   * self-draining: every visit either re-derives a live day or makes its row terminal, after
   * which it never appears again. On a healthy system it costs nothing.
   */
  listActiveVesselDays(fromDate: string, toDate: string): Promise<VesselDay[]>;
  // ── Reservations ───────────────────────────────────────────────────────────
  saveReservation(reservation: Reservation): Promise<void>;
  getReservation(id: ReservationId): Promise<Reservation | null>;
  listReservationsForEvent(eventId: EventId): Promise<Reservation[]>;
  /** Every reservation — the integrity diagnostic's orphan scan. */
  listAllReservations(): Promise<Reservation[]>;

  /**
   * Confirm a `pending` reservation by flipping it to `booked` (14.5, SPEC §2.8.6, issue #916) —
   * the pessimistic write-time backstop that no hold can defeat by timing. In ONE critical
   * section on the hull-day: (0) load the row named by `reservationId`; a row already `booked`
   * returns `{result:"already"}` (redelivered webhook), a missing or non-`pending` row returns
   * `{result:"lost"}` and writes nothing; (1) refuse if any OTHER scheduled trip or any OTHER
   * LIVE pending row overlaps the departure — the row being flipped is exempt by its id, the
   * customer's own earlier attempts by holder token (§2.8.5); (2) materialize the `Event` at its
   * slot identity `(vessel,date,time,source='muster')`, resurrecting a cancelled row in place
   * with the new booking's frozen values (#616) — the `events_muster_slot_identity` partial
   * unique makes concurrent confirms collide, one row per physical boat-slot; (3) claim IFF no
   * OTHER active Muster reservation holds that slot (the whole-boat mutex), setting the row's
   * `status='booked'`, `event_id`, and the `patch` (`updatedAt`, `customerId`, `extrasCents`).
   *
   * Every trip record is measured by `eventHoldMinutes` — its `holdMinutes`, else its trip time,
   * else the standing 100 (issue #1238) — and so is the booking's own candidate `event`; a
   * resurrected cancelled slot takes the new candidate's `holdMinutes`, or none.
   *
   * `event.id` MUST be the deterministic `eventIdForSlot`; `reservation.eventId` on the returned
   * row is reconciled to the actual materialized event id (a pre-existing override wins).
   * `pendingLiveSince` is the caller's clock, `pendingLiveSince(asOf)`: rows reserved at or
   * before it have lapsed. Required, not optional — an absent clock counts no pending row and
   * fails open.
   */
  bookPendingIfHullFree(
    reservationId: ReservationId,
    event: Event,
    patch: ConfirmPatch,
    pendingLiveSince: string,
  ): Promise<
    | { result: "won"; eventId: EventId; reservation: Reservation }
    | { result: "already"; reservation: Reservation }
    | { result: "lost" }
  >;

  /**
   * The pending write (14.4, SPEC §2.8.3–2.8.4): check and insert under ONE hull-day lock. The
   * row is written iff no scheduled Event and no LIVE pending row on the same hull-day overlaps
   * `[time, time + holdMinutes)`. A rival Event is measured by `eventHoldMinutes` (its
   * `holdMinutes`, else its trip time, else 100, issue #1238); the rival pending row is measured
   * by ITS frozen `holdMinutes`;
   * the candidate by its own. A live row with the same non-empty `holderToken` is the asker's
   * earlier attempt and is not counted. `pendingLiveSince` as above. No Event is created — the
   * row names the slot (§2.8.2). `reservation.status` must be `pending`.
   */
  savePendingIfHullFree(
    reservation: Reservation,
    pendingLiveSince: string,
  ): Promise<{ result: "won" } | { result: "lost" }>;

  /**
   * End a still-`pending` reservation (16.1): `status → cancelled`, with `cancelledBy` and
   * `updatedAt`. Returns true iff THIS call made that transition; a missing, booked or already
   * cancelled row returns false and writes nothing.
   *
   * For the operator's unpaid phone booking, which never lapses and so only a person ends
   * (DEC-163). **Guarded, not `saveReservation`:** the customer can pay while the operator presses
   * cancel. The confirm flip locks the row and requires `status='pending'`; so does this, so the two
   * serialize and exactly one wins. A whole-row upsert from the operator's earlier read would
   * instead overwrite a just-booked, paid row with a cancelled pending one.
   *
   * No Event to release: a pending row has none (§2.8.2), so the hull frees the moment the row
   * stops being pending.
   */
  cancelPendingIfUnpaid(
    reservationId: ReservationId,
    by: CancelledBy,
    at: string,
  ): Promise<boolean>;

  /**
   * Cancel a PAID booking and free its boat in ONE save (issue #1228): the reservation goes
   * `booked → cancelled` with `cancelledBy` and `updatedAt`, and its Event goes `cancelled`, together
   * or not at all. A cancelled booking whose boat is still held cannot be created.
   *
   * Returns `{ cancelled, released }`. `cancelled` is true iff THIS call made the transition; a
   * missing, pending or already cancelled row returns `{ cancelled: false, released: false }` and
   * writes nothing, so the first press's `cancelledBy` stands. `released` is true iff this call also
   * cancelled the Event. It is false, with `cancelled: true`, when another active Muster booking
   * still holds the Event, or when the Event is absent, not Muster's or already cancelled: none of
   * those undoes the cancel, or the caller would read a lost press and send no refund.
   *
   * The guard is the same as `cancelPendingIfUnpaid`'s, for the same reason: two presses that both
   * read `booked` — a customer's double tap, or the customer and the operator at once — must not
   * both own the cancel. The owner is the press that goes on to refund.
   *
   * The release is conditional for the reason `bookPendingIfHullFree` is: cancelling the reservation
   * frees the slot at once, so a new buyer can win it between two separate writes, and an
   * unconditional Event write would cancel their live, paid booking. Postgres takes the SAME
   * hull-day advisory lock `bookPendingIfHullFree` takes, first, so the two serialize.
   *
   * **`owedRefund` (issue #1278)** is the refund this cancel owes, inserted unfinished in the SAME
   * write, iff `cancelled` is true: a cancel never commits with its refund lost, and a refund
   * record is never written for a cancel that did not happen. A booking that already has an
   * unfinished record (a sold-out record excepted) refuses it: nothing is cancelled, released or
   * inserted, and the result is `{ cancelled: false, released: false, refused: "refund_unfinished" }`.
   * An already-cancelled booking is answered first, with no `refused`. An insert that fails for any
   * other reason throws and cancels nothing.
   */
  cancelBookingAndRelease(
    reservationId: ReservationId,
    eventId: EventId,
    by: CancelledBy,
    at: string,
    owedRefund?: NewRefundRecord,
  ): Promise<{ cancelled: boolean; released: boolean; refused?: "refund_unfinished" }>;

  /**
   * The row carrying this Stripe PaymentIntent id in its `paymentIntentIds`, or null. How confirm
   * finds the pending row (issue #916). Matches ANY id the row has minted (§2.8.5, 14.6) — a
   * declined-then-retried or superseded intent still resolves to its reservation. One row per id:
   * a given intent is minted for exactly one checkout.
   */
  getReservationByPaymentIntentId(paymentIntentId: string): Promise<Reservation | null>;

  /**
   * Land one checkout attempt on its pending row (14.6, issue #946). APPENDS `paymentIntentId` to
   * `paymentIntentIds` unconditionally — additive, so a superseded id stays findable (§2.8.5) —
   * and re-freezes the customer's answers ONLY while the row is still `pending`.
   *
   * **Also increments `checkoutAttempts`, unguarded** (15.9, issue #977) — this is the only writer
   * of that counter, and it counts the submit whether or not the attempt minted a new intent.
   * `/admin/abandonment` reads it because the id array stopped being a count of attempts in 15.8,
   * when the retry path began reusing an intent it had already minted.
   *
   * **The rule: the customer's answers get re-stated; the world's facts stay frozen.**
   *
   * Written from `attempt` while pending: `customerName`, `partySize`, `email`, `phone`,
   * `invoice`, `updatedAt`. Every one of them is something the buyer can change
   * between a declined card and the next submit, and before #946 none of them landed — the invoice
   * and the Stripe charge repriced for the new answers while the row kept the first attempt's.
   * Six people arrived against a manifest for four; a corrected phone number left the booking link
   * texted to whoever owns the mistyped one (phone is identity, DEC-132).
   *
   * NOT written, and each for its own reason: `id` and `reservedAt` (§2.8.7 — a resubmit must not
   * park the hull by pushing its window forward); `vesselId`, `date`, `time`, `offeringId` (the
   * reuse is matched on the slot, so they cannot differ); `holderToken` (the match key);
   * `holdMinutes` and `tripMinutes` (DEC-161 / criterion 20 — frozen at the first
   * write so an operator edit landing mid-checkout cannot change what this booking meant).
   *
   * **Never writes `status` or `eventId`.** A retry's read can land before a concurrent confirm
   * commits and its write after, so a bare full-row upsert would revert a just-booked, PAID row to
   * `pending` with a null Event — an orphaned booking. This is the guarded write every comparable
   * mutation in the repo uses (the flip's `where status='pending'`, `markPaymentDisputed`'s
   * refunded-row guard); the append is the one part safe to run on a booked row.
   */
  recordCheckoutAttempt(attempt: Reservation, paymentIntentId: string | null): Promise<void>;

  /**
   * **Store the provider customer on the row the moment it exists** (issue #1250), before the intent
   * is minted — so a retry after a failed mint finds it here instead of re-sending
   * `customer_<reservationId>` with a restated name, which Stripe refuses. First one kept
   * (`coalesce`), on any status: it is a fact about the provider, not one of the customer's answers.
   */
  saveStripeCustomerId(reservationId: ReservationId, customerId: string): Promise<void>;

  // ── The reconciler (issue #1236) ───────────────────────────────────────────────────
  /** Timed-out public checkouts with a payment started and not yet checked: status `pending`,
   *  source `muster`, `reservedAt` at or before `liveSince`, at least one id in
   *  `paymentIntentIds`, `paymentCheckedAt` empty; oldest reserved first. */
  listCheckoutsToCheck(liveSince: string): Promise<Reservation[]>;
  /** Mark a checkout checked; writes only while `paymentCheckedAt` is empty. */
  markPaymentChecked(reservationId: ReservationId, at: string): Promise<void>;

  // ── The scheduled balance charge (issue #1254) ─────────────────────────────────────
  /** Booked reservations with `balanceDueAt <= now` and `now < balanceReleaseAt`, ordered by
   *  `balanceDueAt` then `id`. */
  listBalancesDue(now: string): Promise<Reservation[]>;
  /** Claim one attempt before charging it; true only for the caller whose insert landed.
   *  Throws for a reservation that does not exist.
   *
   *  With `staleBefore` (DEC-202), an unfinished claim (no outcome) whose `attemptedAt` is strictly
   *  before it is taken over: its `attemptedAt` is reset to `at` and exactly one caller gets true.
   *  Absent, a claimed attempt is never reclaimed. A finished claim is never reclaimed. */
  claimBalanceAttempt(input: {
    reservationId: ReservationId;
    attempt: number;
    at: string;
    staleBefore?: string;
  }): Promise<boolean>;
  /** Record a claimed attempt's outcome. */
  finishBalanceAttempt(input: {
    reservationId: ReservationId;
    attempt: number;
    outcome: "succeeded" | "declined" | "needs_approval";
    declineCode?: string;
  }): Promise<void>;
  /** Give a claim back (the charge threw), so the next tick re-sends it. */
  releaseBalanceAttempt(input: { reservationId: ReservationId; attempt: number }): Promise<void>;
  /** Every attempt on a booking, ordered by `attempt`. */
  listBalanceAttempts(reservationId: ReservationId): Promise<BalanceChargeAttempt[]>;
  /** Every attempt row, grouped by reservation and ordered by attempt within each — the purchases
   *  list's rollup (issue #1142), the `listAllPayments` shape. The order across reservations follows
   *  each adapter's collation, and no caller depends on it. */
  listAllBalanceAttempts(): Promise<BalanceChargeAttempt[]>;
  /** Store the booking's balance intent (a second call overwrites), appending it once to
   *  `paymentIntentIds`. The only writer of `balancePaymentIntentId`. */
  saveBalancePaymentIntentId(reservationId: ReservationId, intentId: string): Promise<void>;

  /**
   * **Claim the right to send this customer their booking confirmation** (15.3, issue #971).
   *
   * Returns `true` only for the caller whose write transitioned the row from "nobody told" to
   * "told at this instant". Every other caller gets `false` and must not send.
   *
   * **A claim, not a check, and that distinction is the whole point.** The first cut of 15.3 read
   * the row and sent if the column was absent — and `@code-review` found that two callers race for
   * every ordinary booking, not just on a provider redelivery: the signed webhook and
   * `/book/success` (a public, repeatable GET) both run the same confirm, seconds apart by design.
   * Both could pass a read-then-act check before either wrote, and both would send. The gate it
   * replaced could not do that — `outcome === "booked"` was true only for the caller that won the
   * atomic flip, so the database guaranteed one. This restores that guarantee at the send.
   *
   * The send is not idempotent, so the claim must be atomic: one statement, conditional on the
   * column still being null. Same shape as the refund record's claim, for the same reason.
   *
   * **Claim BEFORE sending, and `releaseConfirmationSend` on failure.** Claiming after would be
   * the race above; claiming without releasing would record a send that never happened, which is
   * the defect this task exists to fix wearing a better disguise.
   *
   * Unguarded on `status`: by the time anything confirms, the row is `booked`, and a later
   * cancellation does not un-tell them.
   */
  claimConfirmationSend(reservationId: ReservationId, atIso: string): Promise<boolean>;

  /**
   * Give back a confirmation claim whose send did not happen (15.3, issue #971).
   *
   * Clears the instant, so the next caller — a provider redelivery, the success page, §2.8.9's
   * reconciler — can claim and try again. Without it a failed send is permanently recorded as
   * successful.
   *
   * The one case it cannot cover is the process dying between the claim and the send: the column
   * is set, nobody was told, and no retry re-claims. That window is milliseconds wide where the
   * one it replaced spanned the whole downstream block, and it is the residual §2.8.9 is asked to
   * report — with the caveat that a claimed-but-unsent row looks told to that query, so the
   * reconciler sees this residual only via the missing `Payment` row beside it.
   */
  releaseConfirmationSend(reservationId: ReservationId): Promise<void>;

  // ── The confirmation retry (issue #1239) ──────────────────────────────────────────
  /** Record when a booking's confirmation first failed; writes only while the column is empty. */
  markConfirmationFailed(reservationId: ReservationId, atIso: string): Promise<void>;
  /** Empty the failure time. */
  clearConfirmationFailed(reservationId: ReservationId): Promise<void>;
  /** The rows with status `booked`, a `confirmationFailedAt` and no `confirmationSentAt`. */
  listConfirmationsToRetry(): Promise<Reservation[]>;

  // ── Refund records (issue #1278) ───────────────────────────────────────────
  /** Insert an unfinished record. False when the booking already has an unfinished record (a
   *  `sold_out` record excepted), or the id exists. */
  createRefundRecord(record: NewRefundRecord): Promise<{ created: boolean }>;
  /** One record by id, with its legs. */
  getRefundRecord(id: RefundRecordId): Promise<RefundRecord | null>;
  /** Save a record's planned legs. First write wins. */
  saveRefundLegs(recordId: RefundRecordId, legs: RefundLeg[]): Promise<void>;
  /** Take over a record claimed strictly before `staleBefore`, resetting its claim to `at`. */
  claimRefundRecord(input: { id: RefundRecordId; at: string; staleBefore: string }): Promise<boolean>;
  finishRefundLeg(input: {
    recordId: RefundRecordId;
    paymentIntentId: string;
    outcome: "moved" | "refused";
    refundId?: string;
  }): Promise<void>;
  /** A moved leg failed at the bank. True only the first time, and only for a moved leg. */
  markRefundLegFailedLater(input: { recordId: RefundRecordId; paymentIntentId: string; at: string }): Promise<boolean>;
  finishRefundRecord(input: {
    id: RefundRecordId;
    state: "whole" | "short";
    movedCents: number;
    shortReason?: string;
    at: string;
  }): Promise<void>;
  listUnfinishedRefundRecords(): Promise<RefundRecord[]>;
  /** Oldest first, with legs. */
  listRefundRecordsFor(reservationId: ReservationId): Promise<RefundRecord[]>;
  claimRefundNotice(id: RefundRecordId, at: string): Promise<boolean>;
  markRefundNoticeSent(id: RefundRecordId, at: string): Promise<void>;
  claimRefundAlert(
    id: RefundRecordId,
    kind: "short" | "gave_up" | "notice_in_doubt" | "sold_out_unknown",
    at: string,
  ): Promise<boolean>;
  /** Lower a payment's refunded total — `markPaymentRefunded` only ever raises it. */
  lowerPaymentRefunded(id: PaymentId, byCents: number): Promise<void>;

  // ── Recovery throttle — the public "lost your link?" bound (issue #460) ────
  /**
   * Claim the right to process one recovery request for `contactKey`, or report that a recent
   * one already holds the window.
   *
   * **Claimed BEFORE matching, on every request.** Throttling only successful matches would
   * leave the no-match path unbounded, which is the path that gets abused. `/b/find` is the only
   * unauthenticated endpoint whose success path spends money (an SMS segment per send) and it
   * answers identically either way by design, so nothing on screen would ever show it being
   * hammered.
   *
   * Lazily expired: an existing row whose `cooldownUntil` is
   * at or before `nowIso` is dead and replaced. `{ claimed: false }` is a normal outcome the
   * caller renders as the same confirmation it renders for everything else.
   */
  claimRecoverySend(
    contactKey: string,
    nowIso: string,
    cooldownUntilIso: string,
  ): Promise<{ claimed: boolean }>;

  // ── Gratuity — first-class crew money (12.3, DEC-124) ───────────────────────
  /** Record a collected gratuity. Deterministic id (`grat_${kind}_${sessionId}`) ⇒ idempotent
   *  upsert, so a re-delivered webhook never double-counts. */
  saveGratuity(gratuity: Gratuity): Promise<void>;
  /** Every gratuity on an event — the per-event pool the payroll split (12.3b) sums. */
  listGratuitiesForEvent(eventId: EventId): Promise<Gratuity[]>;
  /**
   * Every gratuity on one BOOKING, oldest first (issue #1048).
   *
   * **The right key, not a new capability — and the distinction is worth stating because the
   * first draft of this comment claimed the stronger thing and the Postgres contract disproved
   * it.** `gratuity.event_id` is FK'd, `saveGratuity` only runs on the booked path, and a cancel
   * leaves `reservation.eventId` in place, so there is no gratuity today whose reservation has
   * no event: `listGratuitiesForEvent` would have answered.
   *
   * It keys on the link the question is actually about. `Gratuity.reservationId` has always been
   * there and nothing queried it; the event is a proxy that is 1:1 only while one whole-boat
   * event means one booking. The union read also has to work for `pending` rows, where the event
   * key cannot even be formed — `eventIdOfBooked` refuses a row that is not booked.
   */
  listGratuitiesForReservation(reservationId: ReservationId): Promise<Gratuity[]>;
  /** Every gratuity — the payroll report's source set (12.3b). */
  listAllGratuities(): Promise<Gratuity[]>;

  // ── Payments (Muster-native reservations — DEC-107) ─────────────────────────
  /** Operator payment config (deposit mode/%, tax rate, balance-due-days), backed by the
   *  `app_settings` KV; an absent key falls to `PAYMENT_CONFIG_DEFAULTS` per field. */
  getPaymentConfig(): Promise<PaymentConfig>;
  setPaymentConfig(patch: Partial<PaymentConfig>, at: string): Promise<void>;
  /** The booking cutoff in whole hours (DEC-193), backed by the `booking.cutoff_hours` key in
   *  `app_settings`. Absent ⇒ 0, no cutoff; an unparseable value ⇒ 0 and a log line
   *  (`parseBookingCutoffHours`). No screen sets it until issue #1166 — SQL and tests do. */
  getBookingCutoffHours(): Promise<number>;
  setBookingCutoffHours(hours: number, at: string): Promise<void>;
  getContactPhone(): Promise<CanonicalPhone | null>;
  setContactPhone(raw: string, at: string): Promise<void>;
  /** Idempotent upsert on the deterministic id — a re-delivered webhook can't double-write. */
  savePayment(payment: Payment): Promise<void>;
  getPayment(id: PaymentId): Promise<Payment | null>;
  listPaymentsForReservation(reservationId: ReservationId): Promise<Payment[]>;
  /** Every payment row — the purchases list's rollup (12.12a). A per-row
   *  `listPaymentsForReservation` would be an N+1 read across the whole order list. */
  listAllPayments(): Promise<Payment[]>;
  /**
   * The payment recorded against a Stripe PaymentIntent, or null (#616).
   *
   * The `charge.refunded` webhook's ONLY handle on the ledger: a refund event names the charge
   * and its intent, never Muster's payment id. Both write paths record
   * `stripePaymentIntentId` — the hosted session's, and the Elements intent's (DEC-134) — so
   * one lookup serves both.
   *
   * A scan of `listAllPayments` would do the same job and is what a first cut reaches for; it
   * is a full table read on the webhook hot path, once per refund, forever. The Postgres
   * adapter has an index for this (`db/migrations/20260810011500_payment_intent_lookup.sql`).
   */
  getPaymentByIntentId(stripePaymentIntentId: string): Promise<Payment | null>;
  /**
   * Record a refund against an already-written payment: sets `refundedCents` and moves
   * `status` to `refunded` or `partially_refunded` by comparing against `amountCents`.
   *
   * The one sanctioned mutation of a payment row, which is otherwise insert-only. It exists
   * because the DEC-109 residual-race auto-refund left the loser's row at `succeeded`
   * forever — refunded money recorded as collected revenue, with no method that could
   * correct it (#522 sweep 1). Idempotent: re-recording the same refund is a no-op.
   */
  markPaymentRefunded(id: PaymentId, refundedTotalCents: number): Promise<void>;
  /**
   * Move a payment through the dispute lifecycle (issue #723) — the second sanctioned mutation
   * of an otherwise insert-only row.
   *
   * `status` is one of `disputed` (funds pulled, outcome pending), `dispute_lost` (gone for
   * good), or `succeeded` (we won; the money came back). Idempotent: the same dispute event
   * redelivered computes the same status and rewrites the same value.
   *
   * **Never overwrites a refunded row.** A refund and a chargeback are different exits for the
   * same money and a row can legitimately see both — a customer refunded by hand who disputes
   * anyway, or a dispute on a charge that was already partly given back. `refunded` and
   * `partially_refunded` carry an AMOUNT (`refundedCents`) that a dispute status would erase,
   * and both already answer `false` to `countsAsPaid`, so the ledger conclusion is unchanged
   * either way. The refund detail is the one worth keeping, so it wins. The dispute is still
   * announced to a human — the alert does not depend on the write landing.
   */
  markPaymentDisputed(
    id: PaymentId,
    status: "disputed" | "dispute_lost" | "succeeded",
  ): Promise<void>;

  // ── Shifts ─────────────────────────────────────────────────────────────────
  saveShift(shift: Shift): Promise<void>;
  getShift(id: ShiftId): Promise<Shift | null>;
  listShifts(): Promise<Shift[]>;
  /**
   * Remove a shift row (DEC-083 merge — tear down the `…-b` side when two split
   * shifts are merged back into one; clearing the cut alone would orphan it). The
   * caller owns referential cleanup: no-FK schema (DEC-DATA-1), so remove the
   * shift's seats first (merge does). No-op if absent.
   */
  removeShift(id: ShiftId): Promise<void>;

  // ── Seats ──────────────────────────────────────────────────────────────────
  saveSeat(seat: Seat): Promise<void>;
  getSeat(id: SeatId): Promise<Seat | null>;
  listSeatsForShift(shiftId: ShiftId): Promise<Seat[]>;
  /** Every seat — the integrity diagnostic's orphan scan. */
  listAllSeats(): Promise<Seat[]>;
  /**
   * Compare-and-swap write — the atomic first-come claim (REQ-CLAIM-1, DEC-020 /
   * DEC-DATA-1). Persists `seat` **only if** the stored row is still in
   * `expectedState`; returns `true` if it applied, `false` if the state had
   * already moved (lost the race). The seat must already exist. The guarantee
   * lives here in the port — identical across adapters, never an RLS policy or
   * trigger — so the ask loop's read-then-write claim becomes a single atomic step
   * against real Postgres.
   */
  saveSeatIfState(seat: Seat, expectedState: SeatState): Promise<boolean>;
  /**
   * Remove a seat row. Used by the builder to prune a surplus **required** seat
   * when a vessel's manning shrinks (SPEC §2.3 reconciliation) — only ever an
   * `Open` orphan; an occupied surplus seat is surfaced for a human, never
   * silently deleted. The caller owns referential cleanup: the schema is no-FK
   * (DEC-DATA-1), so removing a seat that asks/reliability events reference would
   * orphan them — the prune path removes only `Open` seats, which have no asks.
   */
  removeSeat(id: SeatId): Promise<void>;

  // ── Asks ───────────────────────────────────────────────────────────────────
  saveAsk(ask: Ask): Promise<void>;
  getAsk(id: AskId): Promise<Ask | null>;
  listAsksForSeat(seatId: SeatId): Promise<Ask[]>;
  /** Every ask — the integrity diagnostic's orphan scan. */
  listAllAsks(): Promise<Ask[]>;
  /**
   * Remove an ask row (#94). Dev-seed reset primitive: a fixture re-run deletes
   * its prior asks rather than closing them (a closed-with-no-response ask is a
   * real "silent" round, so re-runs would otherwise stack fake history). Real
   * operation never deletes an ask — they're true reliability history. No-op if
   * the id is already gone.
   */
  removeAsk(id: AskId): Promise<void>;

  // ── Admins (auth identity + per-person revoke — DEC-092, revises DEC-020) ──
  /** Persist an admin (upsert by id). */
  saveAdmin(admin: Admin): Promise<void>;
  /** By id (= a crew id). `readSubject`'s revoke gate reads this, then `active`. */
  getAdmin(id: string): Promise<Admin | null>;
  /** By short handle — `db:admin` and the e2e admin fixture resolve handle→id here. */
  getAdminByHandle(handle: string): Promise<Admin | null>;
  /** Every admin — seeding/diagnostics; the set is small (~3). */
  listAdmins(): Promise<Admin[]>;

  // ── Login codes (crew self-serve sign-in — DEC-081) ────────────────────────
  // A SIBLING to magic tokens, keyed by subject (one live code per subject) so a
  // non-unique 6-digit code can be looked up by WHO and attempt-capped. Only the
  // code's hash is stored.
  /** Persist a code (upsert by `(subjectKind, subjectId)`) — re-request replaces. */
  saveLoginCode(code: LoginCode): Promise<void>;
  /** The subject's current code, or null — verify's first read. */
  getLoginCode(
    subjectKind: AuthSubjectKind,
    subjectId: string,
  ): Promise<LoginCode | null>;
  /**
   * Single-use consume as a compare-and-swap: set
   * `consumedAt` **only if** still unconsumed; `true` iff this call consumed it.
   * Two concurrent submits of the same code → exactly one `true`.
   */
  consumeLoginCodeIfUnused(
    subjectKind: AuthSubjectKind,
    subjectId: string,
    consumedAt: string,
  ): Promise<boolean>;
  /**
   * Atomically claim one guess against the brute-force cap (10.3, #297). Increments
   * `attempts` **only if** the code is live (unconsumed) and still under
   * `maxAttempts`, returning its `codeHash`/`expiresAt` + the new `attempts`; `null`
   * if there's no such code (gone, consumed, or already at the cap). Check-and-
   * increment is ONE row-locked statement, so K concurrent guesses can't all read
   * the same pre-increment count and blow past the cap — the ceiling is the whole
   * security model (DEC-081), so it must be race-safe, not check-then-bump.
   *
   * `window` adds the bound `maxAttempts` never had (DEC-142, #522 sweep 2): `attempts`
   * caps guesses per CODE and a re-mint resets it, so without this the sustained rate was
   * `maxAttempts` per resend-cooldown, forever. The window counter survives the re-mint.
   * It is enforced in the SAME statement for the same reason the per-code cap is — a
   * separate read-then-check is a race, and this cap is the security model.
   *
   * `presentedCodeHash` is the hash of the code being TRIED, and it makes the window gate apply
   * to guesses, not to the code itself (issue #801). When it equals the stored `code_hash` the
   * claim bypasses the WINDOW bound (`max`) — a legitimate crew member holding the right code is
   * not locked out for 24h by an attacker who burned the window with wrong guesses — and the
   * claim leaves the window counter UNTOUCHED, because a success is not a failure. The per-code
   * `attempts < maxAttempts` ceiling still applies (DEC-081): a code already spent on 5 wrong
   * guesses stays dead even to a correct 6th. Wrong guesses are unaffected — still window-bounded.
   */
  claimLoginAttempt(
    subjectKind: AuthSubjectKind,
    subjectId: string,
    maxAttempts: number,
    window: FailureWindow,
    presentedCodeHash: string,
  ): Promise<{ codeHash: string; expiresAt: string; attempts: number } | null>;

  // ── Calendar feeds (crew iCal subscription — #355, DEC-098) ────────────────
  // The first PERSISTENT bearer credential. Stores only sha256(token); looked up by
  // hash of the presented token, but persistent + one per
  // crew (`crewMemberId` PK). No re-display — recovery is regenerate (replace).
  /** Mint/replace the crew member's feed (upsert by `crewMemberId`) — rotate = replace. */
  saveCalendarFeed(feed: CalendarFeed): Promise<void>;
  /** The feed whose token hashes to `tokenHash`, or null — the public route's lookup. */
  getCalendarFeedByTokenHash(tokenHash: string): Promise<CalendarFeed | null>;
  /** The crew member's current feed, or null — the UI's "you have a live feed since
   *  `createdAt`" check. Carries no token (hash-only), just existence + timestamps. */
  getCalendarFeedForCrew(crewMemberId: CrewMemberId): Promise<CalendarFeed | null>;
  /** Revoke (hard delete) the crew member's feed. No-op if none. */
  deleteCalendarFeed(crewMemberId: CrewMemberId): Promise<void>;
  /** Best-effort "last synced" stamp — set `lastPolledAt` on a successful fetch.
   *  Keyed by hash (what the route holds); no-op if the feed is gone. */
  touchCalendarFeedPoll(tokenHash: string, polledAt: string): Promise<void>;

  // ── Reliability log (append-only — DEC-008) ───────────────────────────────
  /** Append a reliability event. The log is never mutated, only grown. */
  logReliabilityEvent(event: ReliabilityEvent): Promise<void>;
  /** Read one crew member's events, in insertion order. */
  reliabilityEventsFor(crewMemberId: CrewMemberId): Promise<ReliabilityEvent[]>;
  /** All reliability events across every crew, newest first — the source the
   *  audit trail projects add/drop rows from (#400 Slice B). Mirrors listAllAsks;
   *  the scorer still reads per-crew via reliabilityEventsFor. */
  listAllReliabilityEvents(): Promise<ReliabilityEvent[]>;

  // ── Crew audit log (append-only — #400, DEC-118) ──────────────────────────
  /** Append a crew audit event (add/drop/change + actor). Never mutated, only
   *  grown; separate from the reliability log and never feeds the scorer. */
  appendAuditEvent(event: AuditEvent): Promise<void>;
  /** All crew audit events, newest first (#400 Slice B). The /admin/audit read
   *  unions these with the reliability projection; filtering (crew / kind) is the
   *  read-model's job, like buildAskTrail over listAllAsks. */
  listAuditEvents(): Promise<AuditEvent[]>;

  // ── Reservation trail (append-only — issue #1047, tracked by issue #1053) ──
  /**
   * Append one reservation-trail row. **Idempotent on `id`**: a second append of the
   * same id is a silent no-op and does NOT overwrite the first. That differs from
   * `appendAuditEvent` above on purpose — these emitters sit on at-least-once
   * delivery paths (Stripe redelivers), so a duplicate is an expected event rather
   * than a defect, and a trail that can be rewritten is not a trail.
   *
   * **The caller must never let this throw into a booking.** Wrap it, swallow through
   * `logSwallowed` (src/log.ts, issue #902), and call it AFTER the commit, outside the
   * hull-day lock — a write that cannot throw can still cost a customer their boat by
   * holding the lock longer under contention. Operator's ruling, 2026-09-20.
   *
   * Both keys on the event are optional and neither is a foreign key; a row naming a
   * reservation that no longer exists is legal and is the reason there is no FK.
   */
  appendTrailEvent(event: TrailEvent): Promise<void>;
  /**
   * Every trail row, newest first. Only the EMITTED half — the facts that already
   * persist (`booked`, `imported`, `confirmation_sent`, …) are projected from their
   * own sources by the read model (issue #1048), never stored here. DEC-118: one
   * source per fact, read = union, not dual-write.
   */
  listTrailEvents(): Promise<TrailEvent[]>;
  /**
   * One booking's emitted rows, oldest first — the union read's input (issue #1048).
   *
   * **Both keys, because the table has two on purpose.** A row naming this reservation is
   * obviously its own; a row naming one of the intents this checkout minted is too, and some
   * types only ever carry that one. Matching on `reservationId` alone would drop the money
   * events for a booking that never got written — which is the class the second key exists for.
   *
   * `paymentIntentIds` is the row's own `paymentIntentIds` (§2.8.5 keeps every id a checkout
   * minted). Empty is fine and means "match on the reservation alone".
   *
   * Oldest first, unlike `listTrailEvents` above: this feeds a per-booking history, which reads
   * as a story rather than a feed. `reservation_trail_res_time_idx` and `…_pi_time_idx` both
   * exist for exactly this query.
   */
  listTrailEventsFor(
    reservationId: ReservationId,
    paymentIntentIds: readonly string[],
  ): Promise<TrailEvent[]>;

  // ── SMS consent log (Twilio 10DLC opt-in — append-only audit) ──────────────
  // Written best-effort from the crew-login action when a crew member checks the
  // opt-in box (adapter/edge-side; the domain never reads it). Append-only like the
  // reliability log — a standing "they agreed to vX at HH:MM" record, never mutated.
  /** Append an SMS-consent record. */
  recordSmsConsent(consent: SmsConsent): Promise<void>;
  /** One crew member's consent records, insertion order — the audit read. */
  listSmsConsentsForCrew(crewMemberId: CrewMemberId): Promise<SmsConsent[]>;

  // ── Guest contacts (manifest "we texted them" — #345 Part B) ───────────────
  // Written best-effort from the /api/guest-contact route when someone taps a
  // guest's Text button (edge-side; the domain never reads it). Upsert-latest by
  // reservation: one row per booking = who last texted the guest, and when.
  /** Record (upsert-latest) that a guest was texted. */
  recordGuestContact(contact: GuestContact): Promise<void>;
  /** Every guest contact on one shift — the manifest's per-guest ✓ read. */
  listGuestContactsForShift(shiftId: ShiftId): Promise<GuestContact[]>;

  // ── Engine pause flag (operator control — #124, DEC-054) ───────────────────
  // A single mutable ops setting, NOT a domain aggregate: the autonomous engine
  // tick's arm/disarm switch, flipped from /admin without a redeploy. Typed here
  // on purpose — the adapter hides the `app_settings` key/value mapping so the
  // domain/edge never touches stringly-typed KV (DEC-013).
  /** True if the operator has paused the autonomous engine tick. Absent ⇒ false
   * (running): an autonomous "no babysitting" engine must never infer pause from
   * a missing row (DEC-054). */
  isEnginePaused(): Promise<boolean>;
  /** Set the engine paused/running. `at` = ISO-8601 UTC change time (audit). */
  setEnginePaused(paused: boolean, at: string): Promise<void>;

  // ── Self-claim confirm-gate flag (crew self-serve — DEC-075) ───────────────
  // The seam DEC-075 reserves: when true, a self-claim lands in the (unbuilt)
  // Held/Claimed tier pending operator confirm instead of auto-locking to
  // Confirmed. Typed here — like the engine-pause flag — so the domain never
  // touches the stringly `app_settings` KV (DEC-013).
  /** True if self-claims need operator confirmation. Absent ⇒ false ⇒ auto-lock
   * (mirroring DEC-054's engine_paused absent-⇒-running): a missing row is the
   * MVP default, never a pause toward the reserved tier. */
  selfClaimRequiresConfirmation(): Promise<boolean>;
  /** Set the confirm-gate flag. `at` = ISO-8601 UTC change time (audit). */
  setSelfClaimRequiresConfirmation(value: boolean, at: string): Promise<void>;

  // ── Import-run audit (operator import observability — #128, DEC-056) ───────
  // Adapter-side: persisted through the port so a run's
  // detail survives, but NEVER read by the domain — the importer returns the
  // envelope; the edge assembles + saves the run.
  /** Persist one import run + its identity rows (atomically). */
  saveImportRun(run: ImportRun, items: ImportRunItem[]): Promise<void>;
  /** Read one run + its items by id — the single-run detail view. Null if absent. */
  getImportRun(
    id: ImportRunId,
  ): Promise<{ run: ImportRun; items: ImportRunItem[] } | null>;
  /**
   * The most recent runs, newest first, capped at `limit` — the import history
   * list (#128 Part B). Returns runs only (not their items); the detail view
   * fetches items on drill-in. Takes an explicit `limit` because, unlike the
   * bounded aggregates, the audit log grows with every hourly cron — the one
   * place the port's no-DSL thinness yields to a cap.
   */
  listImportRuns(limit: number): Promise<ImportRun[]>;
  /**
   * Every import-audit item naming one reservation (or shift), oldest run first — with the run
   * clock that dates it (issue #1048).
   *
   * **The reverse index this table never had.** `ImportRunItem.refId` *is* the reservation id,
   * and until now the only way in was `getImportRun(runId)` — so answering "which runs touched
   * this booking" meant walking every run in history.
   *
   * **`ranAt` is the RUN's clock, and the shape says so because the item has none.**
   * `db/migrations/0007_import_audit.sql:23-28` gives `import_run_items` an id, a run, a kind,
   * a ref and a label — no timestamp. Every item in a run therefore shares one instant. Returning
   * it inside the row rather than making the caller join is the point: a caller that had to fetch
   * the run separately could forget, and date an import from nothing at all.
   *
   * Domain-readable, unlike its neighbours above. The import audit was adapter-side by DEC-056
   * because the domain had no business reading a run; the trail's union read does, because
   * DEC-118 makes `import_run_items` the ONE source for `imported` and the alternative is
   * emitting a fourth parallel log over it.
   */
  listImportItemsForRef(refId: string): Promise<ImportItemAtRun[]>;

  // ── Messaging (threads / participants / messages — #111, DEC-051) ──────────
  // The in-app group-chat substrate. Membership is DERIVED at read for the three
  // standing kinds (cohort/shift/all-staff, via deriveMembers over shifts/seats/
  // roster) and PERSISTED only for DMs (DEC-051) — so the sole membership rows
  // are `Participant`s, written for DM threads alone. A snapshotted cohort goes
  // stale the moment the schedule moves (the Xola-trap calendar, DEC-009 spirit).
  /**
   * Persist a thread (upsert by id). The standing kinds use a deterministic id
   * (`standingThreadId`), so `getThread(id) ?? saveThread(...)` is an idempotent
   * find-or-create — one thread per (kind, scope), never a duplicate day-thread.
   */
  saveThread(thread: Thread): Promise<void>;
  getThread(id: ThreadId): Promise<Thread | null>;
  /** Persist a DM participant (upsert by id). DM-only by design (DEC-051) — the
   *  derived kinds compute membership and write nothing here. */
  saveParticipant(participant: Participant): Promise<void>;
  /** A (DM) thread's persisted participants — the input `deriveMembers` reads for
   *  `kind: "dm"`. Empty for the derived kinds (they persist no rows). */
  listParticipantsForThread(threadId: ThreadId): Promise<Participant[]>;
  /** Persist a message (upsert by id). */
  saveMessage(message: Message): Promise<void>;
  /** One thread's messages, oldest-first — chronological by `createdAt`, id as the
   *  deterministic tie-break (parity across adapters). */
  listMessagesForThread(threadId: ThreadId): Promise<Message[]>;
  /**
   * Every thread that has ≥1 message, id-sorted — the doorbell sweep's domain
   * (6.6b, DEC-070). **Not** time-bounded: §7.4 priority can be flipped on an
   * *old* message, so a `createdAt` window would miss it; a quiet thread instead
   * costs the decider one cheap `all_read` pass. A thread with no message never
   * had a ring to fire, so it's excluded.
   */
  listThreadsWithMessages(): Promise<Thread[]>;
  /**
   * A crew member's DM threads — the participant→thread index (#117, DEC-071).
   * The inverse of `listParticipantsForThread`: which DMs is this person in. The
   * crew thread list needs it (DMs are the one kind with no derivable membership —
   * DEC-051 — so they can't be computed from the schedule like cohort/shift), and
   * it's deliberately NOT a scan of `listThreadsWithMessages` (the doorbell's
   * all-subject sweep, DEC-070) filtered to my rows. Id-sorted for parity; empty
   * when the crew member is in no DMs. 6.8's operator "all conversations" view is a
   * separate query — this stays crew-participant-scoped (DMs have only crew rows).
   */
  listDmThreadsForCrew(crewMemberId: CrewMemberId): Promise<Thread[]>;

  // ── Doorbell read / notify state (6.6a, #116, DEC-069) ─────────────────────
  // Per-(subject,thread) last-read / last-rang — the decider's INJECTED readState
  // and notifyState (DEC-068). Thread-scoped + `subjectKey`-keyed, symmetric with
  // `PresencePort.lastActiveFor`: a never-recorded subject is OMITTED from the map
  // (the decider reads absent → null → fail toward ringing). The edge intersects
  // each map with `deriveMembers` and re-keys to the decider's `memberThreadKey`
  // (6.6b) — so the port stays below the decider, never importing its key helper.
  // Substrate now; the call-sites land later — `recordRead` is the crew-app read
  // path (6.7), `recordNotification` is the doorbell tick on a ring (6.6b).
  /** A thread's last-read marks, keyed by `subjectKey` (`${kind}:${id}`). */
  readStateForThread(threadId: ThreadId): Promise<Map<string, string>>;
  /** A thread's last-rang marks, keyed by `subjectKey`. */
  notifyStateForThread(threadId: ThreadId): Promise<Map<string, string>>;
  /** Upsert a subject's last-read for a thread (latest-wins). */
  recordRead(threadId: ThreadId, subject: Subject, at: string): Promise<void>;
  /** Upsert a subject's last-rang for a thread (latest-wins). */
  recordNotification(threadId: ThreadId, subject: Subject, at: string): Promise<void>;

  // ---- Crew-facing shift changes (#769, DEC-158 Decision 4) ----
  //
  // The diff `formShifts` already computes reaches the SMS and is then discarded. Persisting it
  // is what lets the app describe a change to a crew member who arrives ten minutes later —
  // which the SMS half assumes, being a deliberate strict subset of what the app should show.
  //
  // Keyed per crew member throughout, not per shift: `formShifts` emits one entry per assigned
  // seat, and dismissal is per person (two crew on one boat dismiss independently).

  /** Append change records. One call per `formShifts` run, from the caller — never from inside
   *  its loop, which issue #766 already reports as unguarded by a transaction. */
  recordShiftChanges(records: ShiftChangeRow[]): Promise<void>;

  /** Every recorded change for one crew member's shift, oldest-first is not guaranteed —
   *  `foldShiftChanges` sorts. */
  listShiftChanges(shiftId: ShiftId, crewMemberId: CrewMemberId): Promise<ShiftChangeRow[]>;

  /** When this crew member last dismissed this shift's banner, or null if never. */
  shiftChangeLastSeen(shiftId: ShiftId, crewMemberId: CrewMemberId): Promise<string | null>;

  /** Upsert the dismissal marker (latest-wins). Re-raise falls out of `changed_at > last_seen_at`,
   *  so nothing here needs to clear the change rows — and deliberately does not, since a later
   *  change must still be able to describe the window it belongs to. */
  markShiftChangesSeen(shiftId: ShiftId, crewMemberId: CrewMemberId, at: string): Promise<void>;

  // ── Check-in & waivers (Phase 18.1, issue #1115 — docs/design/check-in-and-waivers.md §6) ──
  /**
   * Insert: a second post of the same id is a no-op (`ok`), never an edit to the text.
   * `date_taken` when another version already holds this `effectiveFrom` — one version per
   * instant, held by the store (issue #1137), so two posts racing for one midnight cannot both land.
   */
  postWaiverTemplate(template: WaiverTemplate): Promise<"ok" | "date_taken">;
  /**
   * Rewrite a version that has not taken effect yet — every field but the id. `locked` when the
   * id is unknown or the STORED version has taken effect by `now` (`effectiveFrom <= now`),
   * because from then on someone may have signed it. The check is part of the write, so an edit
   * that arrives a second after midnight is refused, not saved. `date_taken` when the new
   * `effectiveFrom` is another version's (issue #1137); the row is left as it was.
   */
  updateWaiverTemplate(template: WaiverTemplate, now: string): Promise<"updated" | "locked" | "date_taken">;
  getWaiverTemplate(id: WaiverTemplateId): Promise<WaiverTemplate | null>;
  /** Every version, newest `effectiveFrom` first. */
  listWaiverTemplates(): Promise<WaiverTemplate[]>;
  /** The version in force at `at`: the latest `effectiveFrom <= at`. Null before the first. */
  getCurrentWaiverTemplate(at: string): Promise<WaiverTemplate | null>;

  /**
   * Store a trip link (18.3b). **Throws on a duplicate** — a `code` already in use, or a second
   * link for the same departure — with a Postgres-shaped "duplicate key" message on both adapters.
   * The caller (`ensureTripLink`) re-reads or re-mints; an upsert would hand one trip's link to
   * another (DEC-131: the database arbitrates uniqueness).
   */
  insertTripLink(link: TripLink): Promise<void>;
  getTripLinkByCode(code: string): Promise<TripLink | null>;
  getTripLinkForEvent(eventId: EventId): Promise<TripLink | null>;

  /** One signing's rows, written together (a guardian before the minors pointing at them).
   *  Insert-only per row: an existing id is left as it is — a signature is never rewritten, and
   *  nothing merges on a shared phone or email. */
  saveGuests(guests: readonly Guest[]): Promise<void>;
  listGuestsForEvent(eventId: EventId): Promise<Guest[]>;
  listGuestsForReservation(reservationId: ReservationId): Promise<Guest[]>;
  /** Tick a guest aboard (`{at, by}`) or clear the tick (`null`). States the outcome, so a
   *  repeated call lands in the same place. Touches nothing else on the row. */
  setGuestCheckIn(guestId: GuestId, checkIn: { at: string; by: CrewMemberId } | null): Promise<void>;
  /**
   * Tick a guest aboard only while the departure has room: its checked-in guests stay at or under
   * `limit` (the boat's COI max, spec §4a) however many phones tick at once — the count and the
   * write are one serialized step per departure. `"ok"` also for a guest already aboard: the first
   * tick stands and nobody is counted twice. `"not_found"` when the guest is not on `eventId`.
   * Unticking needs no room and stays `setGuestCheckIn(id, null)`.
   */
  checkInGuestIfRoom(
    eventId: EventId,
    guestId: GuestId,
    checkIn: { at: string; by: CrewMemberId },
    limit: number,
  ): Promise<"ok" | "full" | "not_found">;

  /** Set the departure's passenger count — the current value only; a new set replaces it.
   *  Stored on the `events` row but written only here: `saveEvent` never touches it. */
  setDepartureCount(eventId: EventId, count: DepartureCount): Promise<void>;
  getDepartureCount(eventId: EventId): Promise<DepartureCount | null>;
  /**
   * Every departure whose count is above its checked-in signings (18.8) — the integrity page's
   * exception list: people were aboard who were never ticked. Filtered here, not by the caller,
   * and latest departure first. `checkedIn` counts ticked signings, as the mate's screen does.
   */
  listDeparturesCountedAboveCheckedIn(): Promise<CountedAboveCheckedIn[]>;

  /**
   * Claim one reminder window (18.7) before sending it — `claimConfirmationSend`'s shape, for its
   * reason: two ticks that overlap must not both send. True only for the caller whose insert
   * landed; a window already claimed (same booking, trip date and day count) returns false and
   * writes nothing.
   */
  claimWaiverReminder(reminder: WaiverReminder): Promise<boolean>;
  /** Give back a claimed window whose send told nobody, so a later tick can try again. Without
   *  it a failed send reads as a reminder sent. */
  releaseWaiverReminder(reservationId: ReservationId, tripDate: string, daysBefore: number): Promise<void>;
  /** One booking's reminders sent, oldest first — the trail's `waiver_reminder_sent` reads these. */
  listWaiverRemindersForReservation(reservationId: ReservationId): Promise<WaiverReminder[]>;

  /** The module's settings, backed by `checkin.*` keys in `app_settings`; an absent key falls
   *  to `CHECK_IN_CONFIG_DEFAULTS` per field (the `getPaymentConfig` pattern). */
  getCheckInConfig(): Promise<CheckInConfig>;
  setCheckInConfig(patch: Partial<CheckInConfig>, at: string): Promise<void>;

  // ── Rate limiting (Phase 18.3a, issue #1117, DEC-189) ─────────────────────
  /**
   * Count one hit against (bucket, key, window) and return the count AFTER it. One atomic
   * upsert, so simultaneous hits each get their own number. Sweeps every row whose window has
   * ended (`expiresAt <= now`) on the way in — a key that never returns cannot grow the table.
   * Only counts: whether the count is over a limit is the caller's call (DEC-131).
   */
  incrementRateLimit(bucket: string, key: string, windowStart: string, expiresAt: string, now: string): Promise<number>;
  /**
   * Log a refused window — one row per (bucket, key, window). A later write for the same window
   * only ever RAISES `hits`, `refused`, `lastRefusedAt` and `expiresAt`, and only ever lowers
   * `firstRefusedAt`, so an out-of-order write cannot undo a newer one. Sweeps rows past their
   * `expiresAt` on the way in.
   */
  recordRateLimitRefusal(refusal: RateLimitRefusal, now: string): Promise<void>;
  /** The refusal log, for tests and SQL-free reads. Oldest window first. */
  listRateLimitRefusals(): Promise<RateLimitRefusal[]>;
}

/** A persisted `shift_changes` row. Mirrors `FormResult.changedCrew` plus the observation time. */
export interface ShiftChangeRow {
  shiftId: ShiftId;
  crewMemberId: CrewMemberId;
  /** ISO-8601 UTC. */
  changedAt: string;
  added: string[];
  removed: string[];
  /** Earliest scheduled departure before/after. `null` = unknown, NOT unchanged. */
  startBefore: string | null;
  startAfter: string | null;
}
