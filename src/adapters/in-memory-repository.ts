/**
 * In-memory repository adapter (DEC-013).
 *
 * Throwaway-thin: backs every aggregate with a Map and the reliability log with
 * an array. Stored values are cloned on the way in and out so a caller can't
 * mutate the store by holding a reference — the one invariant a real DB gives
 * for free that an in-memory store does not. Good enough to drive M0–M3 tests;
 * discarded when a durable adapter lands.
 */

import type {
  AddOn,
  Customer,
  Admin,
  Ask,
  AuthSubjectKind,
  BalanceChargeAttempt,
  Block,
  BookingCode,
  Credential,
  CrewMember,
  CrewStatus,
  Event,
  Gratuity,
  GustoIdentity,
  Location,
  LoginCode,
  CalendarFeed,
  CancelledBy,
  Offering,
  NewRefundRecord,
  Payment,
  RefundLeg,
  RefundRecord,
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
import { subjectKey } from "../domain/subject.js";
import type {
  AddOnId,
  CustomerId,
  AskId,
  BlockId,
  GratuityId,
  CredentialId,
  CrewMemberId,
  EventId,
  LocationId,
  OfferingId,
  PaymentId,
  PtoWindowId,
  RefundRecordId,
  TimePunchId,
  ReservationId,
  RoleTypeId,
  SeatId,
  ShiftId,
  TenantId,
  VesselId,
} from "../domain/ids.js";
import type { ReliabilityEvent } from "../domain/reliability.js";
import type { AuditEvent } from "../domain/audit.js";
import type { TrailEvent } from "../domain/reservation-trail.js";
import type { SeatState } from "../domain/states.js";
import { TERMINAL_SHIFT_STATES } from "../domain/states.js";
import type { ImportItemAtRun, ImportRun, ImportRunItem } from "../import/import-audit.js";
import type { ImportRunId } from "../domain/ids.js";
import type { Message, Participant, Thread } from "../messaging/entities.js";
import type { MessageId, ParticipantId, ThreadId } from "../domain/ids.js";
import type { ShiftChangeRow } from "../ports/repository.js";
import {
  PAYMENT_CONFIG_DEFAULTS,
  parseBalanceRetryDays,
  parseDepositCents,
  type PaymentConfig,
} from "../reservations/payment-config.js";
import { slotIdentity } from "../reservations/availability.js";
import { isLivePending } from "../reservations/pending.js";
import {
  busyIntervalsFor,
  eventHoldMinutes,
  hullIsBusy,
  minutesOfDay,
  pendingIntervalsFor,
} from "../reservations/hull-busy.js";
import type { FailureWindow, Repository } from "../ports/repository.js";
import type { CanonicalPhone } from "../customers/identity.js";
import { parseContactPhone } from "../reservations/contact-phone.js";
import type { ConfirmPatch } from "../reservations/write-booking.js";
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
import { normalizeCheckInConfig } from "../checkin/entities.js";
import type { RateLimitRefusal } from "../rate-limit/entities.js";

const clone = <T>(value: T): T => structuredClone(value);

/**
 * Set an OPTIONAL field to `value`, or remove it when `value` is undefined.
 *
 * The one operation `exactOptionalPropertyTypes` makes awkward to write inline: a spread can say
 * "this value" or "leave it alone", never "absent". A Postgres adapter writing the same field says
 * it in one word — `set email = $n` with a NULL parameter — so without this the two adapters drift
 * on exactly the case nobody tests, a field the caller cleared.
 */
function assign<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value === undefined) delete target[key];
  else target[key] = value;
}

/** Upsert `subjectKey → at` into a threadId→(subjectKey→ISO) store (latest-wins). */
const upsertThreadState = (
  store: Map<string, Map<string, string>>,
  threadId: ThreadId,
  subject: Subject,
  at: string,
): void => {
  const key = String(threadId);
  const inner = store.get(key) ?? new Map<string, string>();
  inner.set(subjectKey(subject), at);
  store.set(key, inner);
};

export class InMemoryRepository implements Repository {
  readonly #roleTypes = new Map<RoleTypeId, RoleType>();
  readonly #addOns = new Map<AddOnId, AddOn>();
  readonly #customers = new Map<CustomerId, Customer>();
  readonly #bookingCodes = new Map<string, BookingCode>();
  readonly #vessels = new Map<VesselId, Vessel>();
  readonly #crew = new Map<CrewMemberId, CrewMember>();
  readonly #credentials = new Map<CredentialId, Credential>();
  readonly #ptoWindows = new Map<PtoWindowId, PtoWindow>();
  readonly #timePunches = new Map<TimePunchId, TimePunch>();
  readonly #timePunchEdits: TimePunchEdit[] = [];
  readonly #events = new Map<EventId, Event>();
  readonly #reservations = new Map<ReservationId, Reservation>();
  /** Reservation catalog (DEC-123/125) — read-only surface in 12.0; writes 12.8–12.10. */
  readonly #offerings = new Map<OfferingId, Offering>();
  readonly #locations = new Map<LocationId, Location>();
  readonly #blocks = new Map<BlockId, Block>();
  /** Transient checkout-holds (12.1, DEC-109), keyed by id. */
  /** Recovery throttle (issue #460): canonical contact key → ISO cooldown expiry. */
  readonly #recoveryThrottle = new Map<string, string>();
  /** Collected gratuities (12.3, DEC-124), keyed by id. */
  readonly #gratuities = new Map<GratuityId, Gratuity>();
  /** Muster-native payments (DEC-107), keyed by id. */
  readonly #payments = new Map<PaymentId, Payment>();
  /** Payment-config overrides (DEC-107); absent fields fall to PAYMENT_CONFIG_DEFAULTS. */
  #paymentConfig: Partial<PaymentConfig> = {};
  /** `booking.cutoff_hours` (DEC-193). 0 is the fallback — no cutoff. */
  #bookingCutoffHours = 0;
  /** The raw string as written; the read canonicalizes, as the postgres row does. */
  #contactPhone: string | null = null;
  readonly #shifts = new Map<ShiftId, Shift>();
  readonly #seats = new Map<SeatId, Seat>();
  readonly #asks = new Map<AskId, Ask>();
  readonly #admins = new Map<string, Admin>();
  readonly #loginCodes = new Map<string, LoginCode>();
  readonly #calendarFeeds = new Map<string, CalendarFeed>();
  readonly #reliability: ReliabilityEvent[] = [];
  readonly #auditEvents: AuditEvent[] = [];
  readonly #trailEvents: TrailEvent[] = [];
  readonly #smsConsent: SmsConsent[] = [];
  // Guest contacts (#345 Part B) — keyed by reservationId, upsert-latest.
  readonly #guestContacts = new Map<string, GuestContact>();
  // Engine pause flag (#124, DEC-054). Default false = running, mirroring the
  // KV's "absent row ⇒ running" semantics. `#enginePausedAt` mirrors the DB's
  // audit column (no read path through the port — parity, not a feature).
  #enginePaused = false;
  // Written, never read, ON PURPOSE — parity with the DB's audit column, not a feature
  // (see the comment above). DEC-159 records what deleting a write-only field costs:
  // `db/xola-report.ts`'s wire-shape canary was removed as "unused" and shipped a
  // ReferenceError past a green gate.
  // eslint-disable-next-line no-unused-private-class-members -- deliberate parity field
  #enginePausedAt: string | null = null;
  // Self-claim confirm-gate flag (DEC-075). Default false = auto-lock, mirroring
  // the KV's "absent row ⇒ false" semantics. `#selfClaimAt` mirrors the audit col.
  #selfClaimRequiresConfirmation = false;
  // eslint-disable-next-line no-unused-private-class-members -- same as `#enginePausedAt` above
  #selfClaimAt: string | null = null;
  readonly #importRuns = new Map<
    ImportRunId,
    { run: ImportRun; items: ImportRunItem[] }
  >();
  readonly #threads = new Map<ThreadId, Thread>();
  readonly #participants = new Map<ParticipantId, Participant>();
  readonly #messages = new Map<MessageId, Message>();
  // Doorbell read / notify state (6.6a, DEC-069): threadId → (subjectKey → ISO).
  // Two single-writer stores, mirroring the two Postgres tables.
  readonly #reads = new Map<string, Map<string, string>>();
  /** #769 — append-only change log; the read marker is keyed `"<shiftId> <crewMemberId>"`. */
  readonly #shiftChanges: ShiftChangeRow[] = [];
  readonly #shiftChangeReads = new Map<string, string>();
  readonly #notifies = new Map<string, Map<string, string>>();

  // ── Role types (tenant config — DEC-ROLE-1) ───────────────────────────────
  async saveRoleType(roleType: RoleType): Promise<void> {
    this.#roleTypes.set(roleType.id, clone(roleType));
  }
  async getRoleType(id: RoleTypeId): Promise<RoleType | null> {
    const r = this.#roleTypes.get(id);
    return r ? clone(r) : null;
  }
  async listRoleTypes(tenantId: TenantId): Promise<RoleType[]> {
    return [...this.#roleTypes.values()]
      .filter((r) => r.tenantId === tenantId)
      .map(clone);
  }
  async listAllRoleTypes(): Promise<RoleType[]> {
    return [...this.#roleTypes.values()].map(clone);
  }

  // ── Add-ons (first-class sellable extras — #491) ───────────────────────────
  async saveAddOn(addOn: AddOn): Promise<void> {
    this.#addOns.set(addOn.id, clone(addOn));
  }
  async getAddOn(id: AddOnId): Promise<AddOn | null> {
    const a = this.#addOns.get(id);
    return a ? clone(a) : null;
  }
  async listAddOns(): Promise<AddOn[]> {
    return [...this.#addOns.values()].map(clone);
  }

  // ── Customers (contact records — 12.12b, DEC-132) ──────────────────────────
  // The double stays DUMB: it does NOT enforce the phone/display-code UNIQUE indexes the
  // Postgres schema carries, and it holds no FK on `reservation.customerId`. That asymmetry is
  // deliberate (DEC-131) — reimplementing constraint checking here would put integrity in two
  // places, which is the exact smear the service-layer boundary exists to avoid. The adapters
  // diverge only on INVALID writes; the contract suite proves parity over valid operations.
  // The one exception is `getOrCreateCustomerByPhone`, whose RESULT is semantic: callers branch
  // on `created`, so both adapters must agree on which branch wins. Here a phone scan settles
  // it; in Postgres the unique index does.
  async saveCustomer(customer: Customer): Promise<void> {
    this.#customers.set(customer.id, clone(customer));
  }
  async getCustomer(id: CustomerId): Promise<Customer | null> {
    const c = this.#customers.get(id);
    return c ? clone(c) : null;
  }
  async getCustomerByPhone(phoneE164: string): Promise<Customer | null> {
    const c = [...this.#customers.values()].find((x) => x.phoneE164 === phoneE164);
    return c ? clone(c) : null;
  }
  async getCustomerByCode(displayCode: string): Promise<Customer | null> {
    const c = [...this.#customers.values()].find((x) => x.displayCode === displayCode);
    return c ? clone(c) : null;
  }
  async listCustomers(): Promise<Customer[]> {
    return [...this.#customers.values()].map(clone);
  }
  async getOrCreateCustomerByPhone(
    candidate: Customer,
  ): Promise<{ customer: Customer; created: boolean }> {
    const existing = [...this.#customers.values()].find(
      (x) => x.phoneE164 === candidate.phoneE164,
    );
    if (existing) return { customer: clone(existing), created: false };
    this.#customers.set(candidate.id, clone(candidate));
    return { customer: clone(candidate), created: true };
  }
  async listReservationsForCustomer(id: CustomerId): Promise<Reservation[]> {
    return [...this.#reservations.values()]
      .filter((r) => r.customerId === id)
      .map(clone);
  }

  // ── Booking codes (#741, DEC-154) ─────────────────────────────────────────
  // The duplicate-code THROW is enforced here, unlike the phone/display-code UNIQUE indexes
  // above which the double deliberately ignores. Same reason as `getOrCreateCustomerByPhone`:
  // the behaviour is semantic, not just integrity. `ensureBookingCode` catches this exact throw
  // to retry with a fresh mint, so a double that silently overwrote would make the retry loop
  // untestable here and would hand one customer's live link to another booking.
  async saveBookingCode(row: BookingCode): Promise<void> {
    if (this.#bookingCodes.has(row.code)) {
      throw new Error(`duplicate key value violates unique constraint "booking_codes_pkey"`);
    }
    this.#bookingCodes.set(row.code, clone(row));
  }
  async getBookingCode(code: string): Promise<BookingCode | null> {
    const row = this.#bookingCodes.get(code);
    return row ? clone(row) : null;
  }
  async listBookingCodesForReservation(id: ReservationId): Promise<BookingCode[]> {
    return [...this.#bookingCodes.values()]
      .filter((c) => c.reservationId === id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(clone);
  }
  async revokeBookingCode(code: string, atIso: string): Promise<void> {
    const row = this.#bookingCodes.get(code);
    // Already revoked ⇒ keep the FIRST stamp. Re-stamping would rewrite when the link actually
    // died, which is the one fact a "why can't I open my link" conversation turns on.
    if (!row || row.revokedAt) return;
    this.#bookingCodes.set(code, { ...clone(row), revokedAt: atIso });
  }

  // ── Vessels ──────────────────────────────────────────────────────────────
  async saveVessel(vessel: Vessel): Promise<void> {
    this.#vessels.set(vessel.id, clone(vessel));
  }
  async getVessel(id: VesselId): Promise<Vessel | null> {
    const v = this.#vessels.get(id);
    return v ? clone(v) : null;
  }
  async listVessels(): Promise<Vessel[]> {
    return [...this.#vessels.values()].map(clone);
  }

  // ── Crew ───────────────────────────────────────────────────────────────────
  async saveCrewMember(crew: CrewMember): Promise<void> {
    this.#crew.set(crew.id, clone(crew));
  }
  async getCrewMember(id: CrewMemberId): Promise<CrewMember | null> {
    const c = this.#crew.get(id);
    return c ? clone(c) : null;
  }
  async updateCrewContact(
    id: CrewMemberId,
    fields: { name?: string; phone?: string; email?: string | null },
  ): Promise<CrewMember | null> {
    const c = this.#crew.get(id);
    if (!c) return null;
    // Mutate only the passed fields — mirrors the targeted UPDATE (DEC-094): a
    // whole-entity overwrite would drop concurrent reliability/status changes.
    if (fields.name !== undefined) c.name = fields.name;
    if (fields.phone !== undefined) c.phone = fields.phone;
    if (fields.email !== undefined) {
      if (fields.email === null) delete c.email;
      else c.email = fields.email;
    }
    return clone(c);
  }
  async setCrewStatus(id: CrewMemberId, status: CrewStatus): Promise<CrewMember | null> {
    const c = this.#crew.get(id);
    if (!c) return null;
    c.status = status;
    return clone(c);
  }
  async updateCrewWeekdaysOff(
    id: CrewMemberId,
    weekdaysOff: number[],
  ): Promise<CrewMember | null> {
    const c = this.#crew.get(id);
    if (!c) return null;
    // Targeted mutation (DEC-094): only weekdaysOff, so a concurrent engine write
    // to reliability/status isn't clobbered. Empty ⇒ omit (parity with postgres,
    // which reads the []-default column back as absent).
    if (weekdaysOff.length === 0) delete c.weekdaysOff;
    else c.weekdaysOff = [...weekdaysOff];
    return clone(c);
  }
  async updateCrewGusto(
    id: CrewMemberId,
    gusto: GustoIdentity,
  ): Promise<CrewMember | null> {
    const c = this.#crew.get(id);
    if (!c) return null;
    c.gusto = { ...gusto }; // targeted mutation (DEC-094) — only the gusto field
    return clone(c);
  }
  async addCrewMemberWithCredential(m: CrewMember, cred: Credential): Promise<void> {
    // In-memory can't partially fail, but keep the both-or-neither contract.
    this.#crew.set(m.id, clone(m));
    this.#credentials.set(cred.id, clone(cred));
  }
  async listCrewMembers(): Promise<CrewMember[]> {
    return [...this.#crew.values()].map(clone);
  }

  // ── Credentials (1:n per crew member — SPEC §2.1) ──────────────────────────
  async saveCredential(credential: Credential): Promise<void> {
    this.#credentials.set(credential.id, clone(credential));
  }
  async getCredential(id: CredentialId): Promise<Credential | null> {
    const c = this.#credentials.get(id);
    return c ? clone(c) : null;
  }
  async listCredentialsForCrew(
    crewMemberId: CrewMemberId,
  ): Promise<Credential[]> {
    return [...this.#credentials.values()]
      .filter((c) => c.crewMemberId === crewMemberId)
      .map(clone);
  }
  async listAllCredentials(): Promise<Credential[]> {
    return [...this.#credentials.values()].map(clone);
  }
  async removeCredential(id: CredentialId): Promise<void> {
    this.#credentials.delete(id);
  }

  // ── PTO windows (suppression-only — DEC-009) ───────────────────────────────
  async savePtoWindow(window: PtoWindow): Promise<void> {
    this.#ptoWindows.set(window.id, clone(window));
  }
  async listPtoWindowsForCrew(
    crewMemberId: CrewMemberId,
  ): Promise<PtoWindow[]> {
    return [...this.#ptoWindows.values()]
      .filter((w) => w.crewMemberId === crewMemberId)
      .map(clone);
  }
  async listAllPtoWindows(): Promise<PtoWindow[]> {
    return [...this.#ptoWindows.values()].map(clone);
  }
  async removePtoWindow(id: PtoWindowId): Promise<void> {
    this.#ptoWindows.delete(id);
  }

  // ── Time punches (SPEC §2.9) ───────────────────────────────────────────────
  async saveTimePunch(punch: TimePunch): Promise<void> {
    // Deliberately does NOT enforce the one-open-punch partial unique index — the
    // double stays dumb about constraints (see the Customers note above, DEC-131):
    // integrity lives in the schema, and mirroring it here would put it in two
    // places. `clockIn`'s check is what makes the use case deterministic on both
    // adapters; the index is what survives a real concurrent tap on Postgres.
    this.#timePunches.set(punch.id, clone(punch));
  }
  async getTimePunch(id: TimePunchId): Promise<TimePunch | null> {
    const p = this.#timePunches.get(id);
    return p ? clone(p) : null;
  }
  async getOpenPunchForCrew(crewMemberId: CrewMemberId): Promise<TimePunch | null> {
    const open = [...this.#timePunches.values()].find(
      (p) => p.crewMemberId === crewMemberId && p.outAt === null,
    );
    return open ? clone(open) : null;
  }
  async listTimePunchesForCrew(crewMemberId: CrewMemberId): Promise<TimePunch[]> {
    return [...this.#timePunches.values()]
      .filter((p) => p.crewMemberId === crewMemberId)
      .sort((a, b) => b.inAt.localeCompare(a.inAt))
      .map(clone);
  }
  async listTimePunchesBetween(
    fromInstant: string,
    toInstant: string,
  ): Promise<TimePunch[]> {
    // Half-open [from, to) — see the port doc. ISO-8601 UTC strings compare
    // lexicographically iff they're the same shape, which `.toISOString()` guarantees.
    return [...this.#timePunches.values()]
      .filter((p) => p.inAt >= fromInstant && p.inAt < toInstant)
      .sort((a, b) => a.inAt.localeCompare(b.inAt))
      .map(clone);
  }
  async listAllTimePunches(): Promise<TimePunch[]> {
    return [...this.#timePunches.values()].map(clone);
  }
  async removeTimePunch(id: TimePunchId): Promise<void> {
    this.#timePunches.delete(id);
  }

  // ── Time-punch edit trail (#635) ───────────────────────────────────────────
  // An array, not a Map — append-only, and the `reliability_events` precedent.
  async appendTimePunchEdit(edit: TimePunchEdit): Promise<void> {
    this.#timePunchEdits.push(clone(edit));
  }
  async listTimePunchEdits(timePunchId: TimePunchId): Promise<TimePunchEdit[]> {
    return this.#timePunchEdits
      .filter((e) => e.timePunchId === timePunchId)
      .sort((a, b) => a.at.localeCompare(b.at))
      .map(clone);
  }

  // ── Events ─────────────────────────────────────────────────────────────────
  async saveEvent(event: Event): Promise<void> {
    this.#events.set(event.id, clone(event));
  }
  async getEvent(id: EventId): Promise<Event | null> {
    const e = this.#events.get(id);
    return e ? clone(e) : null;
  }
  async listEvents(): Promise<Event[]> {
    return [...this.#events.values()].map(clone);
  }
  async listEventsForVesselDays(days: readonly VesselDay[]): Promise<Event[]> {
    // Both statuses, deliberately (#999): an all-cancelled vessel-day must still be visited so its
    // shift derives to `Cancelled`. An empty `days` yields nothing, never everything.
    const wanted = new Set(days.map((d) => `${String(d.vesselId)}|${d.date}`));
    return [...this.#events.values()]
      .filter((e) => wanted.has(`${String(e.vesselId)}|${e.date}`))
      .map(clone);
  }
  async listActiveVesselDays(fromDate: string, toDate: string): Promise<VesselDay[]> {
    const out = new Map<string, VesselDay>();
    const add = (vesselId: VesselId, date: string) => {
      out.set(`${String(vesselId)}|${date}`, { vesselId, date });
    };
    for (const e of this.#events.values()) {
      if (e.date >= fromDate && e.date <= toDate) add(e.vesselId, e.date);
    }
    // No lower date bound on this half, on purpose: a vessel-day that goes bad and then ages past
    // the window would otherwise never be repaired. Terminal rows are excluded so the set drains —
    // every visit either re-derives a live day or makes it terminal, after which it stops coming back.
    for (const s of this.#shifts.values()) {
      if (!TERMINAL_SHIFT_STATES.has(s.state)) add(s.vesselId, s.date);
    }
    return [...out.values()];
  }

  // ── Reservation catalog (DEC-123/125) ───────────────────────────────────────
  async listOfferings(): Promise<Offering[]> {
    return [...this.#offerings.values()].map(clone);
  }
  async getOffering(id: OfferingId): Promise<Offering | null> {
    const o = this.#offerings.get(id);
    return o ? clone(o) : null;
  }
  async saveOffering(offering: Offering): Promise<void> {
    this.#offerings.set(offering.id, clone(offering));
  }
  async listLocations(): Promise<Location[]> {
    return [...this.#locations.values()].map(clone);
  }
  async getLocation(id: LocationId): Promise<Location | null> {
    const l = this.#locations.get(id);
    return l ? clone(l) : null;
  }
  async saveLocation(location: Location): Promise<void> {
    this.#locations.set(location.id, clone(location));
  }
  async listBlocks(): Promise<Block[]> {
    return [...this.#blocks.values()].map(clone);
  }
  async saveBlock(block: Block): Promise<void> {
    this.#blocks.set(block.id, clone(block));
  }
  async removeBlock(id: BlockId): Promise<void> {
    this.#blocks.delete(id);
  }

  // ── Coexistence partition — Muster-owned vessel-days (DEC-106) ───────────────
  // ── Payments (DEC-107) ──────────────────────────────────────────────────────
  async getPaymentConfig(): Promise<PaymentConfig> {
    const config = { ...PAYMENT_CONFIG_DEFAULTS, ...this.#paymentConfig };
    // The deposit reads through the same parse Postgres applies to its stored text, so a value that
    // is not whole cents falls to the default and is logged in both adapters (issue #1250).
    const stored = this.#paymentConfig.depositCents;
    // The retry days likewise: Postgres stores the comma list as text and parses it on read, so this
    // double renders what it holds the same way and a list that does not parse reads as the default
    // and is logged in both adapters (issue #1254).
    const retry = this.#paymentConfig.balanceRetryDaysAfterDue;
    return {
      ...config,
      depositCents: parseDepositCents(stored === undefined ? undefined : String(stored)),
      balanceRetryDaysAfterDue: parseBalanceRetryDays(retry === undefined ? undefined : retry.join(",")),
    };
  }
  async setPaymentConfig(patch: Partial<PaymentConfig>, _at: string): Promise<void> {
    this.#paymentConfig = { ...this.#paymentConfig, ...patch };
  }
  async getBookingCutoffHours(): Promise<number> {
    return this.#bookingCutoffHours;
  }
  async setBookingCutoffHours(hours: number, _at: string): Promise<void> {
    this.#bookingCutoffHours = hours;
  }
  async getContactPhone(): Promise<CanonicalPhone | null> {
    return parseContactPhone(this.#contactPhone);
  }
  async setContactPhone(raw: string, _at: string): Promise<void> {
    this.#contactPhone = raw;
  }
  async savePayment(payment: Payment): Promise<void> {
    // Insert-only (mirrors the postgres `on conflict do nothing`): a payment row is
    // immutable once written, so a re-delivered webhook is a no-op, not an overwrite.
    if (!this.#payments.has(payment.id)) this.#payments.set(payment.id, clone(payment));
  }
  async getPayment(id: PaymentId): Promise<Payment | null> {
    const p = this.#payments.get(id);
    return p ? clone(p) : null;
  }
  async listAllPayments(): Promise<Payment[]> {
    return [...this.#payments.values()].map(clone);
  }
  async getPaymentByIntentId(stripePaymentIntentId: string): Promise<Payment | null> {
    const p = [...this.#payments.values()].find(
      (x) => x.stripePaymentIntentId === stripePaymentIntentId,
    );
    return p ? clone(p) : null;
  }
  async markPaymentRefunded(id: PaymentId, refundedTotalCents: number): Promise<void> {
    // Mirrors the postgres `greatest(coalesce(...))`: idempotent on redelivery, accumulating
    // across partial refunds, and the status derived from the row's own amount.
    const p = this.#payments.get(id);
    if (!p) return;
    const total = Math.max(p.refundedCents ?? 0, refundedTotalCents);
    this.#payments.set(id, {
      ...clone(p),
      refundedCents: total,
      status: total >= p.amountCents ? "refunded" : "partially_refunded",
    });
  }
  async markPaymentDisputed(
    id: PaymentId,
    status: "disputed" | "dispute_lost" | "succeeded",
  ): Promise<void> {
    // Mirrors the postgres `where ... and status not in ('refunded','partially_refunded')`:
    // a refund carries an amount a dispute status would erase, and both already count as
    // not-paid, so the refund detail wins. See the port doc for why.
    // `dispute_lost` is terminal — mirrors the postgres predicate. A stale `updated` redelivered
    // after the `closed` that resolved it must not reopen a settled loss (issue #723).
    const p = this.#payments.get(id);
    if (!p) return;
    if (
      p.status === "refunded" ||
      p.status === "partially_refunded" ||
      p.status === "dispute_lost"
    ) {
      return;
    }
    this.#payments.set(id, { ...clone(p), status });
  }
  async listPaymentsForReservation(reservationId: ReservationId): Promise<Payment[]> {
    return [...this.#payments.values()]
      .filter((p) => p.reservationId === reservationId)
      .map(clone);
  }

  // ── Reservations ───────────────────────────────────────────────────────────
  /**
   * Store a caller-supplied whole row, keeping the attempt counter this repository owns (15.9).
   *
   * Postgres says this by leaving `checkout_attempts` out of `RESERVATION_COLUMNS` altogether: the
   * upsert never names the column, so an insert takes `default 0` and an update leaves whatever is
   * there. This double has no column list to omit it from, so it has to say the same thing out
   * loud — never read `reservation.checkoutAttempts`, always take the stored one. A caller holding
   * a row it read before two retries would otherwise rewind the count to zero here and not there.
   */
  #storeWholeReservation(reservation: Reservation): void {
    const stored = this.#reservations.get(reservation.id);
    // The provider customer and the saved card have the same owners in Postgres: they are not in
    // `RESERVATION_COLUMNS`, so a whole-row write neither sets nor clears them (issue #1250) —
    // `recordCheckoutAttempt` sets the customer once, the confirm flip sets the card.
    // The balance intent likewise (issue #1254): only `saveBalancePaymentIntentId` writes it.
    // `paymentCheckedAt` too (issue #1236): only `markPaymentChecked` writes it.
    // `confirmationFailedAt` likewise (issue #1239): only `markConfirmationFailed` and
    // `clearConfirmationFailed` write it.
    const {
      stripeCustomerId: _c,
      stripePaymentMethodId: _p,
      balancePaymentIntentId: _b,
      paymentCheckedAt: _k,
      confirmationFailedAt: _f,
      ...incoming
    } = reservation;
    this.#reservations.set(
      reservation.id,
      clone({
        ...incoming,
        checkoutAttempts: stored?.checkoutAttempts ?? 0,
        ...(stored?.stripeCustomerId !== undefined ? { stripeCustomerId: stored.stripeCustomerId } : {}),
        ...(stored?.stripePaymentMethodId !== undefined
          ? { stripePaymentMethodId: stored.stripePaymentMethodId }
          : {}),
        ...(stored?.balancePaymentIntentId !== undefined
          ? { balancePaymentIntentId: stored.balancePaymentIntentId }
          : {}),
        ...(stored?.paymentCheckedAt !== undefined ? { paymentCheckedAt: stored.paymentCheckedAt } : {}),
        ...(stored?.confirmationFailedAt !== undefined ? { confirmationFailedAt: stored.confirmationFailedAt } : {}),
      }),
    );
  }

  async saveReservation(reservation: Reservation): Promise<void> {
    this.#storeWholeReservation(reservation);
  }
  async getReservation(id: ReservationId): Promise<Reservation | null> {
    const r = this.#reservations.get(id);
    return r ? clone(r) : null;
  }
  async listReservationsForEvent(eventId: EventId): Promise<Reservation[]> {
    return [...this.#reservations.values()]
      .filter((r) => r.eventId === eventId)
      .map(clone);
  }
  async listAllReservations(): Promise<Reservation[]> {
    return [...this.#reservations.values()].map(clone);
  }

  async bookPendingIfHullFree(
    reservationId: ReservationId,
    event: Event,
    patch: ConfirmPatch,
    pendingLiveSince: string,
  ): Promise<
    | { result: "won"; eventId: EventId; reservation: Reservation }
    | { result: "already"; reservation: Reservation }
    | { result: "lost" }
  > {
    // Single-threaded JS ⇒ trivially atomic; the Postgres adapter enforces the same under
    // real concurrency (advisory lock on the hull-day + row lock). (0) the row must be there
    // and still `pending` — a `booked` row is a redelivery (`already`), anything else is `lost`
    // and writes nothing.
    const row = this.#reservations.get(reservationId);
    if (!row) return { result: "lost" };
    if (row.status === "booked") return { result: "already", reservation: clone(row) };
    if (row.status !== "pending") return { result: "lost" };

    // (1) the HULL must be free over this departure — any other scheduled trip, either source,
    // at an overlapping time (#615, #691), and any OTHER live pending row measured by its own
    // hold minutes (§2.8.3). This precedes materialization: losing here must not leave an event
    // row behind.
    const slotKey = slotIdentity(event.vesselId, event.date, event.time);
    const busy = busyIntervalsFor(
      // Exempt only the MUSTER event at this exact slot — that is the slot being claimed
      // (a pre-existing override). A Xola event at the same clock time is a foreign occupant
      // and must still block: exempting by time alone re-opens #615.
      [...this.#events.values()].filter(
        (e) =>
          !(e.source === "muster" && slotIdentity(e.vesselId, e.date, e.time) === slotKey),
      ),
      event.vesselId,
      event.date,
    );
    // The row being flipped IS a live pending row on this hull — exempt it by id, or it refuses
    // its own booking. The customer's earlier same-token attempts are exempt too (§2.8.5).
    const pending = pendingIntervalsFor(
      [...this.#reservations.values()],
      event.vesselId,
      event.date,
      pendingLiveSince,
      { reservationId: String(reservationId), holderToken: row.holderToken },
    );
    if (
      hullIsBusy(
        [...busy, ...pending],
        minutesOfDay(event.time),
        eventHoldMinutes(event),
      )
    ) {
      return { result: "lost" };
    }
    const key = slotKey;
    let existing = [...this.#events.values()].find(
      (e) =>
        e.source === "muster" &&
        e.status === "scheduled" &&
        slotIdentity(e.vesselId, e.date, e.time) === key,
    );
    if (!existing) {
      // RESURRECT a cancelled slot (#616), explicitly. Postgres has to do this because
      // `events_muster_slot_identity` is status-agnostic and a cancelled row keeps owning the
      // identity; here the same case used to be handled BY ACCIDENT, and only sometimes. The
      // `#events.set(event.id, …)` below happens to overwrite the cancelled row whenever the
      // candidate's deterministic `eventIdForSlot` id matches it — but a slot backed by an
      // operator OVERRIDE row carries a different id, so the old code left the cancelled
      // override in place and added a SECOND event at the same identity: a state the database
      // index makes impossible. Divergence between the double and production is precisely the
      // DEC-131 trap, so state the behaviour rather than inherit it from a Map key collision.
      //
      // Same field policy as the pg adapter: re-freeze capacity/price/duration from the new
      // candidate (this customer's quoted fare), leave `dock` alone.
      const cancelled = [...this.#events.values()].find(
        (e) =>
          e.source === "muster" &&
          e.status === "cancelled" &&
          slotIdentity(e.vesselId, e.date, e.time) === key,
      );
      if (cancelled) {
        // **Overwrite price, duration and hold minutes UNCONDITIONALLY, including to absent.** Postgres
        // writes `price = $5` / `duration_minutes = $6` / `hold_minutes = $7` from `?? null`, so a candidate with no duration
        // NULLS the resurrected row. Spreading only when defined — the obvious shape — instead
        // keeps the previous cancelled booking's duration, and `writeSlotBooking` genuinely omits
        // it whenever the offering carries no `tripLengthMinutes` (`write-booking.ts:117`). That
        // divergence is the DEC-131 trap this very method exists to close, one field narrower;
        // code review caught it here.
        const revived: Event = {
          ...clone(cancelled),
          status: "scheduled",
          capacity: event.capacity,
        };
        delete revived.price;
        delete revived.durationMinutes;
        delete revived.holdMinutes;
        if (event.price !== undefined) revived.price = event.price;
        if (event.durationMinutes !== undefined) revived.durationMinutes = event.durationMinutes;
        if (event.holdMinutes !== undefined) revived.holdMinutes = event.holdMinutes;
        this.#events.set(revived.id, revived);
        existing = revived;
      } else {
        this.#events.set(event.id, clone(event));
        existing = event;
      }
    }
    const eventId = existing.id;
    // (2) whole-boat mutex against the actual event id — source-scoped. Excludes the row being
    // flipped so it never blocks itself.
    const blocked = [...this.#reservations.values()].some(
      (r) =>
        r.eventId === eventId &&
        r.source === "muster" &&
        r.status === "booked" &&
        r.id !== reservationId,
    );
    if (blocked) return { result: "lost" };
    // (3) FLIP the pending row in place: same id, everything checkout froze intact, plus the
    // confirm patch. Not an insert — one row per booking (§2.8.6). Patch fields are set only
    // when present (exactOptionalPropertyTypes — never spread an explicit `undefined`).
    const booked: Reservation = {
      ...row,
      status: "booked",
      // An operator's booking becomes an ordinary one the moment it is paid (16.1): `admin` only
      // ever meant "awaiting payment, never lapses" (DEC-163). Same write as the flip, so no
      // reader can see a booked `admin` row that the `muster`-scoped mutex above cannot.
      source: row.source === "admin" ? "muster" : row.source,
      eventId,
      updatedAt: patch.updatedAt,
      ...(patch.customerId !== undefined ? { customerId: patch.customerId } : {}),
      ...(patch.extrasCents !== undefined ? { extrasCents: patch.extrasCents } : {}),
      ...(patch.stripePaymentMethodId !== undefined
        ? { stripePaymentMethodId: patch.stripePaymentMethodId }
        : {}),
    };
    this.#reservations.set(reservationId, clone(booked));
    return { result: "won", eventId, reservation: clone(booked) };
  }

  async savePendingIfHullFree(
    reservation: Reservation,
    pendingLiveSince: string,
  ): Promise<{ result: "won" } | { result: "lost" }> {
    // The pending write (14.4, §2.8.3). Single-threaded ⇒ check-then-insert is atomic here; the
    // Postgres adapter takes the hull-day advisory lock for the same section. The candidate is
    // measured by ITS hold minutes against every scheduled trip and every live pending row on
    // the hull-day, each rival by its own. No self-exemption against events: a pending row has
    // no Event yet, so any scheduled trip at its slot is somebody else's.
    if (reservation.status !== "pending") throw new Error("savePendingIfHullFree: status must be pending");
    const { vesselId, date, time, holdMinutes } = reservation;
    if (!vesselId || !date || !time || holdMinutes === undefined) {
      throw new Error("savePendingIfHullFree: a pending row names vesselId, date, time and holdMinutes");
    }
    const busy = [
      ...busyIntervalsFor([...this.#events.values()], vesselId, date),
      ...pendingIntervalsFor([...this.#reservations.values()], vesselId, date, pendingLiveSince, {
        holderToken: reservation.holderToken,
      }),
    ];
    if (hullIsBusy(busy, minutesOfDay(time), holdMinutes)) return { result: "lost" };
    this.#storeWholeReservation(reservation);
    return { result: "won" };
  }

  async cancelPendingIfUnpaid(
    reservationId: ReservationId,
    by: CancelledBy,
    at: string,
  ): Promise<boolean> {
    // Single-threaded ⇒ the status check and the write are atomic; Postgres gets the same from
    // `where status='pending'` against the confirm flip's row lock.
    const row = this.#reservations.get(reservationId);
    if (!row || row.status !== "pending") return false;
    this.#reservations.set(reservationId, { ...row, status: "cancelled", cancelledBy: by, updatedAt: at });
    return true;
  }

  async cancelBookingAndRelease(
    reservationId: ReservationId,
    eventId: EventId,
    by: CancelledBy,
    at: string,
    owedRefund?: NewRefundRecord,
  ): Promise<{ cancelled: boolean; released: boolean; refused?: "refund_unfinished" }> {
    // Single-threaded ⇒ atomic as one block; Postgres gets the same from one transaction under the
    // hull-day advisory lock.
    const row = this.#reservations.get(reservationId);
    if (!row || row.status !== "booked") return { cancelled: false, released: false };
    // The refund it owes goes in with it (issue #1278): refused when a record is in flight, thrown
    // BEFORE anything is written when the insert would fail, so nothing is cancelled either way.
    if (owedRefund) {
      if (this.#hasUnfinishedRefund(reservationId)) {
        return { cancelled: false, released: false, refused: "refund_unfinished" };
      }
      if (this.#refundRecords.has(owedRefund.id)) {
        throw new Error(`cancelBookingAndRelease: refund record ${owedRefund.id} already exists`);
      }
      this.#refundRecords.set(owedRefund.id, this.#newRefundRecord(owedRefund));
    }
    this.#reservations.set(reservationId, { ...row, status: "cancelled", cancelledBy: by, updatedAt: at });
    const event = this.#events.get(eventId);
    if (!event || event.source !== "muster" || event.status !== "scheduled") {
      return { cancelled: true, released: false };
    }
    const claimed = [...this.#reservations.values()].some(
      (r) => r.eventId === eventId && r.source === "muster" && r.status === "booked",
    );
    if (claimed) return { cancelled: true, released: false };
    this.#events.set(eventId, { ...clone(event), status: "cancelled" });
    return { cancelled: true, released: true };
  }

  async getReservationByPaymentIntentId(paymentIntentId: string): Promise<Reservation | null> {
    // Matches ANY id the row minted (§2.8.5, 14.6) — a superseded intent still resolves.
    const hit = [...this.#reservations.values()].find((r) =>
      r.paymentIntentIds?.includes(paymentIntentId),
    );
    return hit ? clone(hit) : null;
  }

  async recordCheckoutAttempt(attempt: Reservation, paymentIntentId: string | null): Promise<void> {
    const row = this.#reservations.get(attempt.id);
    if (!row) return;
    // Append is always safe (additive); status/eventId are NEVER touched, so a concurrent confirm
    // that already flipped this row to booked is not reverted. The customer's answers re-freeze
    // only while still pending.
    // `null` = this attempt reused the intent it already had and minted nothing (15.8). The
    // answers and the invoice still re-freeze; there is simply no new id to append.
    const paymentIntentIds =
      paymentIntentId === null
        ? (row.paymentIntentIds ?? [])
        : [...(row.paymentIntentIds ?? []), paymentIntentId];
    // Unconditional, for the same reason the append is (15.9): a customer whose submit landed after
    // a rival took the hull still submitted. This is the only writer of the counter.
    const checkoutAttempts = (row.checkoutAttempts ?? 0) + 1;
    // The provider customer is written once and the first is kept (issue #1250), on any status —
    // like the append, it is a fact about the provider, not one of the customer's answers.
    const stripeCustomerId = row.stripeCustomerId ?? attempt.stripeCustomerId;
    const withCustomer = stripeCustomerId !== undefined ? { stripeCustomerId } : {};
    if (row.status !== "pending") {
      this.#reservations.set(attempt.id, clone({ ...row, paymentIntentIds, checkoutAttempts, ...withCustomer }));
      return;
    }
    const next: Reservation = {
      ...row,
      paymentIntentIds,
      checkoutAttempts,
      ...withCustomer,
      // The customer's answers, re-stated (#946).
      customerName: attempt.customerName,
      partySize: attempt.partySize,
      // Spread-if-present, never an explicit `undefined` (`exactOptionalPropertyTypes`) — and it
      // is the right semantics anyway: an attempt that carries no invoice must leave the frozen
      // one standing, which is what Postgres's `coalesce` does on the same write.
      ...(attempt.invoice !== undefined ? { invoice: attempt.invoice } : {}),
      ...(attempt.updatedAt !== undefined ? { updatedAt: attempt.updatedAt } : {}),
    };
    // The three OPTIONAL answers clear when the attempt omits them, rather than keeping the
    // previous one — this is a re-statement of what the buyer last submitted, so a cleared email
    // is an answer too. `delete` because a spread cannot express "absent" under
    // `exactOptionalPropertyTypes`, and Postgres expresses the same thing as a plain assignment
    // of NULL. The two adapters must agree on the empty case as well as the changed one.
    assign(next, "email", attempt.email);
    assign(next, "phone", attempt.phone);
    // The balance dates are the invoice's (issue #1250): an attempt with no balance clears them.
    assign(next, "balanceDueAt", attempt.balanceDueAt);
    assign(next, "balanceReleaseAt", attempt.balanceReleaseAt);
    this.#reservations.set(attempt.id, clone(next));
  }

  async saveStripeCustomerId(reservationId: ReservationId, customerId: string): Promise<void> {
    const row = this.#reservations.get(reservationId);
    if (!row || row.stripeCustomerId !== undefined) return;
    this.#reservations.set(reservationId, clone({ ...row, stripeCustomerId: customerId }));
  }

  // ── The reconciler (issue #1236) ───────────────────────────────────────────────────────────
  async listCheckoutsToCheck(liveSince: string): Promise<Reservation[]> {
    // `isLivePending` false is "timed out"; it also calls an admin row live, so `source` is checked
    // beside it. A row with no `reservedAt` is off the list, which `isLivePending` alone would not do
    // (`abandonedCheckouts` guards it the same way).
    return [...this.#reservations.values()]
      .filter(
        (r) =>
          r.status === "pending" &&
          r.source === "muster" &&
          r.reservedAt !== undefined &&
          !isLivePending(r, liveSince) &&
          (r.paymentIntentIds?.length ?? 0) > 0 &&
          r.paymentCheckedAt === undefined,
      )
      .sort((a, b) => Date.parse(a.reservedAt!) - Date.parse(b.reservedAt!) || String(a.id).localeCompare(String(b.id)))
      .map(clone);
  }
  async markPaymentChecked(reservationId: ReservationId, at: string): Promise<void> {
    // Only while the column is empty, as the Postgres `where payment_checked_at is null`.
    const row = this.#reservations.get(reservationId);
    if (!row || row.paymentCheckedAt !== undefined) return;
    this.#reservations.set(reservationId, clone({ ...row, paymentCheckedAt: at }));
  }

  // ── The scheduled balance charge (issue #1254) ─────────────────────────────────────────────
  #balanceAttempts = new Map<string, BalanceChargeAttempt>();
  #balanceAttemptKey(reservationId: ReservationId, attempt: number): string {
    return `${reservationId}:${attempt}`;
  }

  async listBalancesDue(now: string): Promise<Reservation[]> {
    const at = Date.parse(now);
    return [...this.#reservations.values()]
      .filter(
        (r) =>
          r.status === "booked" &&
          r.balanceDueAt !== undefined &&
          r.balanceReleaseAt !== undefined &&
          Date.parse(r.balanceDueAt) <= at &&
          at < Date.parse(r.balanceReleaseAt),
      )
      .sort((a, b) => Date.parse(a.balanceDueAt!) - Date.parse(b.balanceDueAt!) || a.id.localeCompare(b.id))
      .map(clone);
  }
  async claimBalanceAttempt(input: {
    reservationId: ReservationId;
    attempt: number;
    at: string;
    staleBefore?: string;
  }): Promise<boolean> {
    // The attempt table's foreign key lives only in Postgres (parity audit S3-13), so this double
    // refuses a booking that does not exist itself.
    if (!this.#reservations.has(input.reservationId)) {
      throw new Error(`claimBalanceAttempt: reservation ${input.reservationId} does not exist`);
    }
    const key = this.#balanceAttemptKey(input.reservationId, input.attempt);
    const existing = this.#balanceAttempts.get(key);
    if (existing) {
      // DEC-202: an unfinished claim strictly older than `staleBefore` is taken over, its clock reset.
      if (
        input.staleBefore === undefined ||
        existing.outcome !== undefined ||
        !(Date.parse(existing.attemptedAt) < Date.parse(input.staleBefore))
      ) {
        return false;
      }
      this.#balanceAttempts.set(key, { ...existing, attemptedAt: input.at });
      return true;
    }
    this.#balanceAttempts.set(key, {
      reservationId: input.reservationId,
      attempt: input.attempt,
      attemptedAt: input.at,
    });
    return true;
  }
  async finishBalanceAttempt(input: {
    reservationId: ReservationId;
    attempt: number;
    outcome: "succeeded" | "declined" | "needs_approval";
    declineCode?: string;
  }): Promise<void> {
    const key = this.#balanceAttemptKey(input.reservationId, input.attempt);
    const row = this.#balanceAttempts.get(key);
    if (!row) return;
    this.#balanceAttempts.set(key, {
      ...row,
      outcome: input.outcome,
      ...(input.declineCode !== undefined ? { declineCode: input.declineCode } : {}),
    });
  }
  async releaseBalanceAttempt(input: { reservationId: ReservationId; attempt: number }): Promise<void> {
    this.#balanceAttempts.delete(this.#balanceAttemptKey(input.reservationId, input.attempt));
  }
  async listBalanceAttempts(reservationId: ReservationId): Promise<BalanceChargeAttempt[]> {
    return [...this.#balanceAttempts.values()]
      .filter((a) => a.reservationId === reservationId)
      .sort((a, b) => a.attempt - b.attempt)
      .map(clone);
  }
  async listAllBalanceAttempts(): Promise<BalanceChargeAttempt[]> {
    return [...this.#balanceAttempts.values()]
      .sort((a, b) =>
        a.reservationId === b.reservationId
          ? a.attempt - b.attempt
          : String(a.reservationId).localeCompare(String(b.reservationId)),
      )
      .map(clone);
  }
  async saveBalancePaymentIntentId(reservationId: ReservationId, intentId: string): Promise<void> {
    const row = this.#reservations.get(reservationId);
    if (!row) return;
    const ids = row.paymentIntentIds ?? [];
    this.#reservations.set(
      reservationId,
      clone({
        ...row,
        balancePaymentIntentId: intentId,
        paymentIntentIds: ids.includes(intentId) ? ids : [...ids, intentId],
      }),
    );
  }

  async claimConfirmationSend(reservationId: ReservationId, atIso: string): Promise<boolean> {
    const row = this.#reservations.get(reservationId);
    if (!row) return false;
    // Mirrors Postgres's `where confirmation_sent_at is null … returning id`: already set means
    // somebody else holds the claim, so this caller must not send. Single-threaded here, so the
    // read and the write cannot interleave — the atomicity the real adapter needs a statement for.
    if (row.confirmationSentAt !== undefined) return false;
    this.#reservations.set(reservationId, clone({ ...row, confirmationSentAt: atIso }));
    return true;
  }

  async releaseConfirmationSend(reservationId: ReservationId): Promise<void> {
    const row = this.#reservations.get(reservationId);
    if (!row) return;
    const { confirmationSentAt: _cleared, ...rest } = row;
    this.#reservations.set(reservationId, clone(rest));
  }

  // ── The confirmation retry (issue #1239) ───────────────────────────────────────────────────
  async markConfirmationFailed(reservationId: ReservationId, atIso: string): Promise<void> {
    // Only while the column is empty, as the Postgres `where confirmation_failed_at is null`.
    const row = this.#reservations.get(reservationId);
    if (!row || row.confirmationFailedAt !== undefined) return;
    this.#reservations.set(reservationId, clone({ ...row, confirmationFailedAt: atIso }));
  }
  async clearConfirmationFailed(reservationId: ReservationId): Promise<void> {
    const row = this.#reservations.get(reservationId);
    if (!row) return;
    const { confirmationFailedAt: _cleared, ...rest } = row;
    this.#reservations.set(reservationId, clone(rest));
  }
  async listConfirmationsToRetry(): Promise<Reservation[]> {
    return [...this.#reservations.values()]
      .filter(
        (r) =>
          r.status === "booked" && r.confirmationFailedAt !== undefined && r.confirmationSentAt === undefined,
      )
      .sort(
        (a, b) =>
          Date.parse(a.confirmationFailedAt!) - Date.parse(b.confirmationFailedAt!) ||
          String(a.id).localeCompare(String(b.id)),
      )
      .map(clone);
  }

  // ── Refund records (issue #1278) ───────────────────────────────────────────
  // The double holds the same rule the partial unique index holds in Postgres: one unfinished
  // record per booking, the sold-out reason excepted. A leg's result is written in place.
  #refundRecords = new Map<string, RefundRecord>();

  #hasUnfinishedRefund(reservationId: ReservationId): boolean {
    return [...this.#refundRecords.values()].some(
      (r) => r.reservationId === reservationId && r.state === "unfinished" && r.reason !== "sold_out",
    );
  }
  #newRefundRecord(record: NewRefundRecord): RefundRecord {
    const { legs, ...rest } = record;
    return clone({ ...rest, movedCents: 0, state: "unfinished", claimedAt: record.createdAt, legs: legs ?? [] });
  }

  async createRefundRecord(record: NewRefundRecord): Promise<{ created: boolean }> {
    if (!this.#reservations.has(record.reservationId)) {
      throw new Error(`createRefundRecord: reservation ${record.reservationId} does not exist`);
    }
    if (this.#refundRecords.has(record.id)) return { created: false };
    if (record.reason !== "sold_out" && this.#hasUnfinishedRefund(record.reservationId)) return { created: false };
    this.#refundRecords.set(record.id, this.#newRefundRecord(record));
    return { created: true };
  }
  async getRefundRecord(id: RefundRecordId): Promise<RefundRecord | null> {
    const r = this.#refundRecords.get(id);
    return r ? clone(r) : null;
  }
  async saveRefundLegs(recordId: RefundRecordId, legs: RefundLeg[]): Promise<void> {
    const r = this.#refundRecords.get(recordId);
    // First write wins, as Postgres's "no legs yet" check does.
    if (!r || r.legs.length > 0) return;
    this.#refundRecords.set(recordId, { ...r, legs: clone(legs) });
  }
  async claimRefundRecord(input: { id: RefundRecordId; at: string; staleBefore: string }): Promise<boolean> {
    const r = this.#refundRecords.get(input.id);
    if (!r || r.state !== "unfinished") return false;
    if (!(Date.parse(r.claimedAt) < Date.parse(input.staleBefore))) return false;
    this.#refundRecords.set(input.id, { ...r, claimedAt: input.at });
    return true;
  }
  async finishRefundLeg(input: {
    recordId: RefundRecordId;
    paymentIntentId: string;
    outcome: "moved" | "refused";
    refundId?: string;
  }): Promise<void> {
    const r = this.#refundRecords.get(input.recordId);
    if (!r) return;
    this.#refundRecords.set(input.recordId, {
      ...r,
      legs: r.legs.map((l) =>
        l.paymentIntentId !== input.paymentIntentId || l.outcome === "failed_later"
          ? l
          : {
              ...l,
              outcome: input.outcome,
              ...(input.refundId !== undefined ? { refundId: input.refundId } : {}),
            },
      ),
    });
  }
  async markRefundLegFailedLater(input: {
    recordId: RefundRecordId;
    paymentIntentId: string;
    at: string;
  }): Promise<boolean> {
    const r = this.#refundRecords.get(input.recordId);
    const failed = r?.legs.find((l) => l.paymentIntentId === input.paymentIntentId);
    if (!r || !failed || failed.outcome !== "moved") return false;
    const shortReason = r.state === "short" ? r.shortReason : "failed_later";
    const { shortReason: _was, ...rest } = r;
    this.#refundRecords.set(input.recordId, {
      ...rest,
      legs: r.legs.map((l) =>
        l === failed ? { ...l, outcome: "failed_later" as const, failedAt: input.at } : l,
      ),
      movedCents: Math.max(0, r.movedCents - failed.cents),
      state: "short",
      ...(shortReason !== undefined ? { shortReason } : {}),
    });
    return true;
  }
  async finishRefundRecord(input: {
    id: RefundRecordId;
    state: "whole" | "short";
    movedCents: number;
    shortReason?: string;
    at: string;
  }): Promise<void> {
    const r = this.#refundRecords.get(input.id);
    if (!r) return;
    const { shortReason: _cleared, ...rest } = r;
    this.#refundRecords.set(input.id, {
      ...rest,
      state: input.state,
      movedCents: input.movedCents,
      finishedAt: input.at,
      ...(input.shortReason !== undefined ? { shortReason: input.shortReason } : {}),
    });
  }
  async listUnfinishedRefundRecords(): Promise<RefundRecord[]> {
    return [...this.#refundRecords.values()]
      .filter((r) => r.state === "unfinished")
      // Stable: records written at the same instant keep the order they were inserted in.
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(clone);
  }
  async listRefundRecordsFor(reservationId: ReservationId): Promise<RefundRecord[]> {
    return [...this.#refundRecords.values()]
      .filter((r) => r.reservationId === reservationId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(clone);
  }
  async claimRefundNotice(id: RefundRecordId, at: string): Promise<boolean> {
    const r = this.#refundRecords.get(id);
    if (!r || r.noticeClaimedAt !== undefined) return false;
    this.#refundRecords.set(id, { ...r, noticeClaimedAt: at });
    return true;
  }
  async markRefundNoticeSent(id: RefundRecordId, at: string): Promise<void> {
    const r = this.#refundRecords.get(id);
    if (r) this.#refundRecords.set(id, { ...r, noticeSentAt: at });
  }
  #refundAlerts = new Set<string>();
  async claimRefundAlert(
    id: RefundRecordId,
    kind: "short" | "gave_up" | "notice_in_doubt" | "sold_out_unknown",
    _at: string,
  ): Promise<boolean> {
    const key = `${id}:${kind}`;
    if (!this.#refundRecords.has(id) || this.#refundAlerts.has(key)) return false;
    this.#refundAlerts.add(key);
    return true;
  }
  async lowerPaymentRefunded(id: PaymentId, byCents: number): Promise<void> {
    // Mirrors the postgres `where status in ('refunded','partially_refunded')`, with the status
    // moving with the total the way `markPaymentRefunded`'s does.
    const p = this.#payments.get(id);
    if (!p || (p.status !== "refunded" && p.status !== "partially_refunded")) return;
    const total = Math.max(0, (p.refundedCents ?? 0) - byCents);
    this.#payments.set(id, { ...clone(p), refundedCents: total, status: total > 0 ? "partially_refunded" : "succeeded" });
  }

  // ── Recovery throttle (issue #460) ────────────────────────────────────────
  // Enforced by the double, unlike the uniques it deliberately ignores, because the RESULT is
  // semantic: the recovery action branches on `claimed` to decide whether to spend an SMS.
  async claimRecoverySend(
    contactKey: string,
    nowIso: string,
    cooldownUntilIso: string,
  ): Promise<{ claimed: boolean }> {
    // Sweep every expired row, matching the Postgres adapter — the table would otherwise grow
    // one row per novel contact, forever.
    for (const [key, until] of this.#recoveryThrottle) {
      if (until <= nowIso) this.#recoveryThrottle.delete(key);
    }
    const cooldownUntil = this.#recoveryThrottle.get(contactKey);
    // A dead window is not a block — otherwise a customer who tried once could never try again.
    if (cooldownUntil && cooldownUntil > nowIso) return { claimed: false };
    this.#recoveryThrottle.set(contactKey, cooldownUntilIso);
    return { claimed: true };
  }


  // ── Gratuity (12.3, DEC-124) ────────────────────────────────────────────────
  async saveGratuity(gratuity: Gratuity): Promise<void> {
    this.#gratuities.set(gratuity.id, clone(gratuity)); // deterministic id ⇒ idempotent
  }
  async listGratuitiesForEvent(eventId: EventId): Promise<Gratuity[]> {
    return [...this.#gratuities.values()].filter((g) => g.eventId === eventId).map(clone);
  }
  async listGratuitiesForReservation(reservationId: ReservationId): Promise<Gratuity[]> {
    // Keyed on the BOOKING, not its event (issue #1048) — a pending or cancelled row has no
    // event to key on. Oldest first: this feeds a chronological history.
    return [...this.#gratuities.values()]
      .filter((g) => String(g.reservationId) === String(reservationId))
      .map(clone)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  async listAllGratuities(): Promise<Gratuity[]> {
    return [...this.#gratuities.values()].map(clone);
  }

  // ── Shifts ─────────────────────────────────────────────────────────────────
  async saveShift(shift: Shift): Promise<void> {
    this.#shifts.set(shift.id, clone(shift));
  }
  async getShift(id: ShiftId): Promise<Shift | null> {
    const s = this.#shifts.get(id);
    return s ? clone(s) : null;
  }
  async listShifts(): Promise<Shift[]> {
    return [...this.#shifts.values()].map(clone);
  }
  async removeShift(id: ShiftId): Promise<void> {
    this.#shifts.delete(id);
  }

  // ── Seats ──────────────────────────────────────────────────────────────────
  async saveSeat(seat: Seat): Promise<void> {
    this.#seats.set(seat.id, clone(seat));
  }
  async getSeat(id: SeatId): Promise<Seat | null> {
    const s = this.#seats.get(id);
    return s ? clone(s) : null;
  }
  async saveSeatIfState(seat: Seat, expectedState: SeatState): Promise<boolean> {
    // Single-threaded JS makes this trivially atomic here; the contract it
    // upholds is what matters — the Postgres adapter enforces the same CAS under
    // real concurrency (REQ-CLAIM-1, DEC-020).
    const current = this.#seats.get(seat.id);
    if (!current || current.state !== expectedState) return false;
    this.#seats.set(seat.id, clone(seat));
    return true;
  }
  async removeSeat(id: SeatId): Promise<void> {
    this.#seats.delete(id);
  }
  async listSeatsForShift(shiftId: ShiftId): Promise<Seat[]> {
    return [...this.#seats.values()]
      .filter((s) => s.shiftId === shiftId)
      .map(clone);
  }
  async listAllSeats(): Promise<Seat[]> {
    return [...this.#seats.values()].map(clone);
  }

  // ── Asks ───────────────────────────────────────────────────────────────────
  async saveAsk(ask: Ask): Promise<void> {
    this.#asks.set(ask.id, clone(ask));
  }
  async getAsk(id: AskId): Promise<Ask | null> {
    const a = this.#asks.get(id);
    return a ? clone(a) : null;
  }
  async listAsksForSeat(seatId: SeatId): Promise<Ask[]> {
    return [...this.#asks.values()]
      .filter((a) => a.seatId === seatId)
      .map(clone);
  }
  async listAllAsks(): Promise<Ask[]> {
    return [...this.#asks.values()].map(clone);
  }
  async removeAsk(id: AskId): Promise<void> {
    this.#asks.delete(id);
  }

  // ── Admins (auth identity + per-person revoke — DEC-092) ───────────────────
  async saveAdmin(admin: Admin): Promise<void> {
    this.#admins.set(admin.id, clone(admin));
  }
  async getAdmin(id: string): Promise<Admin | null> {
    const a = this.#admins.get(id);
    return a ? clone(a) : null;
  }
  async getAdminByHandle(handle: string): Promise<Admin | null> {
    const a = [...this.#admins.values()].find((x) => x.handle === handle);
    return a ? clone(a) : null;
  }
  async listAdmins(): Promise<Admin[]> {
    return [...this.#admins.values()].map(clone);
  }

  // ── Login codes (crew self-serve sign-in — DEC-081) ────────────────────────
  async saveLoginCode(c: LoginCode): Promise<void> {
    // Mirrors the postgres upsert: the re-mint replaces the code and resets `attempts`,
    // but CARRIES the failure window forward. Letting the mint clear it would restore the
    // mint-guess-mint loop DEC-142 exists to close, and the double has to hold the same
    // rule or the contract suite proves parity on a hole.
    const key = `${c.subjectKind}:${c.subjectId}`;
    const prior = this.#loginCodes.get(key);
    this.#loginCodes.set(
      key,
      clone({
        ...c,
        ...(prior?.failedSince !== undefined ? { failedSince: prior.failedSince } : {}),
        ...(prior?.failedInWindow !== undefined
          ? { failedInWindow: prior.failedInWindow }
          : {}),
      }),
    );
  }
  async getLoginCode(
    subjectKind: AuthSubjectKind,
    subjectId: string,
  ): Promise<LoginCode | null> {
    const c = this.#loginCodes.get(`${subjectKind}:${subjectId}`);
    return c ? clone(c) : null;
  }
  async consumeLoginCodeIfUnused(
    subjectKind: AuthSubjectKind,
    subjectId: string,
    consumedAt: string,
  ): Promise<boolean> {
    // Single-threaded JS makes this atomic; the contract — single-use CAS — is
    // what Postgres enforces under real concurrency.
    const key = `${subjectKind}:${subjectId}`;
    const current = this.#loginCodes.get(key);
    if (!current || current.consumedAt !== undefined) return false;
    this.#loginCodes.set(key, clone({ ...current, consumedAt }));
    return true;
  }
  async claimLoginAttempt(
    subjectKind: AuthSubjectKind,
    subjectId: string,
    maxAttempts: number,
    window: FailureWindow,
    presentedCodeHash: string,
  ): Promise<{ codeHash: string; expiresAt: string; attempts: number } | null> {
    const key = `${subjectKind}:${subjectId}`;
    const current = this.#loginCodes.get(key);
    if (
      !current ||
      current.consumedAt !== undefined ||
      current.attempts >= maxAttempts
    ) {
      return null;
    }
    // The presented code is CORRECT (#801) — it bypasses the window bound and leaves the counter
    // untouched, because a success is not a failure. Mirrors the `code_hash = $7` arms in the SQL.
    // `attempts >= maxAttempts` above still applies, so a code spent on `maxAttempts` wrong guesses
    // is dead even to a correct one (DEC-081).
    const correct = current.codeHash === presentedCodeHash;
    // Mirrors the postgres CTE (DEC-142): `stale` decided ONCE, then reused by the guard,
    // the new window start, and the reset-or-increment. String compare on ISO-8601 UTC is
    // ordering-correct, and it's what the SQL side does — a Date.parse here would be a
    // second implementation of the comparison, free to disagree at a boundary.
    const stale = current.failedSince === undefined || current.failedSince < window.startsAt;
    if (!correct && !stale && (current.failedInWindow ?? 0) >= window.max) return null;

    const attempts = current.attempts + 1;
    // A correct guess leaves the window as it found it. A live window keeps its own `failedSince`
    // — the spread already carries it — so only a stale (or first-ever) window stamps a new start.
    const next: LoginCode = correct
      ? { ...current, attempts }
      // eslint-disable-next-line sonarjs/no-nested-conditional -- baselined, lift to a named function (#928)
      : stale
        ? { ...current, attempts, failedSince: window.now, failedInWindow: 1 }
        : { ...current, attempts, failedInWindow: (current.failedInWindow ?? 0) + 1 };
    this.#loginCodes.set(key, clone(next));
    return { codeHash: current.codeHash, expiresAt: current.expiresAt, attempts };
  }

  // ── Calendar feeds (crew iCal subscription — #355, DEC-098) ────────────────
  async saveCalendarFeed(feed: CalendarFeed): Promise<void> {
    this.#calendarFeeds.set(String(feed.crewMemberId), clone(feed));
  }
  async getCalendarFeedByTokenHash(tokenHash: string): Promise<CalendarFeed | null> {
    const f = [...this.#calendarFeeds.values()].find(
      (x) => x.tokenHash === tokenHash,
    );
    return f ? clone(f) : null;
  }
  async getCalendarFeedForCrew(
    crewMemberId: CrewMemberId,
  ): Promise<CalendarFeed | null> {
    const f = this.#calendarFeeds.get(String(crewMemberId));
    return f ? clone(f) : null;
  }
  async deleteCalendarFeed(crewMemberId: CrewMemberId): Promise<void> {
    this.#calendarFeeds.delete(String(crewMemberId));
  }
  async touchCalendarFeedPoll(
    tokenHash: string,
    polledAt: string,
  ): Promise<void> {
    const entry = [...this.#calendarFeeds.entries()].find(
      ([, x]) => x.tokenHash === tokenHash,
    );
    if (entry) this.#calendarFeeds.set(entry[0], clone({ ...entry[1], lastPolledAt: polledAt }));
  }

  // ── Reliability log (append-only — DEC-008) ───────────────────────────────
  async logReliabilityEvent(event: ReliabilityEvent): Promise<void> {
    this.#reliability.push(clone(event));
  }
  async reliabilityEventsFor(
    crewMemberId: CrewMemberId,
  ): Promise<ReliabilityEvent[]> {
    return this.#reliability
      .filter((e) => e.crewMemberId === crewMemberId)
      .map(clone);
  }
  async listAllReliabilityEvents(): Promise<ReliabilityEvent[]> {
    // Match pg's `order by timestamp desc, seq desc` exactly: reverse gives
    // insertion-desc (the seq-desc tiebreak), then a STABLE sort by timestamp
    // desc keeps that order within equal timestamps. Same shape on both adapters
    // so a direct caller isn't at the mercy of which repo it holds.
    return this.#reliability
      .map(clone)
      .reverse()
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  // ── Reservation trail (append-only — issue #1047, DEC-118) ────────────────
  // The header here said "Crew audit log (#400)" until issue #1048. That log is
  // `appendAuditEvent` / `listAuditEvents`, directly below — two logs, two subjects,
  // and the section divider named the wrong one.
  async appendTrailEvent(event: TrailEvent): Promise<void> {
    // Idempotent on id, matching the pg adapter's `on conflict do nothing`. The FIRST
    // write is the one that happened — an emitter on an at-least-once path (Stripe
    // redelivers) must not be able to rewrite history by arriving twice.
    if (this.#trailEvents.some((e) => e.id === event.id)) return;
    this.#trailEvents.push(clone(event));
  }
  async listTrailEvents(): Promise<TrailEvent[]> {
    // Same ordering contract as pg: timestamp desc, insertion-desc tiebreak.
    return this.#trailEvents
      .map(clone)
      .reverse()
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }
  async listTrailEventsFor(
    reservationId: ReservationId,
    paymentIntentIds: readonly string[],
  ): Promise<TrailEvent[]> {
    // EITHER key matches (issue #1048) — the table has two on purpose and some types only
    // ever carry the second. Ascending here, unlike the list above: this feeds a per-booking
    // history, which reads oldest-first. Insertion order is the tiebreak, standing in for pg's
    // `seq` — two rows at one instant must not swap between adapters.
    const intents = new Set(paymentIntentIds.map(String));
    return this.#trailEvents
      .filter(
        (e) =>
          (e.reservationId !== undefined && String(e.reservationId) === String(reservationId)) ||
          (e.paymentIntentId !== undefined && intents.has(String(e.paymentIntentId))),
      )
      .map(clone)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  async appendAuditEvent(event: AuditEvent): Promise<void> {
    this.#auditEvents.push(clone(event));
  }
  async listAuditEvents(): Promise<AuditEvent[]> {
    // Same ordering contract as listAllReliabilityEvents / pg: timestamp desc,
    // insertion-desc tiebreak (stable sort over the reversed array).
    return this.#auditEvents
      .map(clone)
      .reverse()
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  async recordSmsConsent(consent: SmsConsent): Promise<void> {
    this.#smsConsent.push(clone(consent));
  }
  async listSmsConsentsForCrew(crewMemberId: CrewMemberId): Promise<SmsConsent[]> {
    return this.#smsConsent
      .filter((c) => c.crewMemberId === crewMemberId)
      .map(clone);
  }

  async recordGuestContact(contact: GuestContact): Promise<void> {
    this.#guestContacts.set(String(contact.reservationId), clone(contact));
  }
  async listGuestContactsForShift(shiftId: ShiftId): Promise<GuestContact[]> {
    return [...this.#guestContacts.values()]
      .filter((c) => c.shiftId === shiftId)
      .map(clone);
  }

  // ── Engine pause flag (operator control — #124, DEC-054) ───────────────────
  async isEnginePaused(): Promise<boolean> {
    return this.#enginePaused;
  }
  async setEnginePaused(paused: boolean, at: string): Promise<void> {
    this.#enginePaused = paused;
    this.#enginePausedAt = at;
  }

  // ── Self-claim confirm-gate flag (DEC-075) ─────────────────────────────────
  async selfClaimRequiresConfirmation(): Promise<boolean> {
    return this.#selfClaimRequiresConfirmation;
  }
  async setSelfClaimRequiresConfirmation(
    value: boolean,
    at: string,
  ): Promise<void> {
    this.#selfClaimRequiresConfirmation = value;
    this.#selfClaimAt = at;
  }

  // ── Import-run audit (#128) ────────────────────────────────────────────────
  async saveImportRun(run: ImportRun, items: ImportRunItem[]): Promise<void> {
    this.#importRuns.set(run.id, clone({ run, items }));
  }
  async getImportRun(
    id: ImportRunId,
  ): Promise<{ run: ImportRun; items: ImportRunItem[] } | null> {
    const r = this.#importRuns.get(id);
    return r ? clone(r) : null;
  }
  async listImportItemsForRef(refId: string): Promise<ImportItemAtRun[]> {
    // The reverse index the table never had (issue #1048). Oldest run first, `runId` breaking
    // ranAt ties so two runs stamped the same instant cannot swap between adapters.
    return [...this.#importRuns.values()]
      .flatMap(({ run, items }) =>
        items
          .filter((i) => i.refId === refId)
          .map((i) => ({ kind: i.kind, runId: run.id, ranAt: run.ranAt, label: i.label })),
      )
      .sort((a, b) => a.ranAt.localeCompare(b.ranAt) || String(a.runId).localeCompare(String(b.runId)));
  }
  async listImportRuns(limit: number): Promise<ImportRun[]> {
    return [...this.#importRuns.values()]
      .map((e) => e.run)
      // newest first; id desc breaks ranAt ties deterministically so the order
      // matches the Postgres adapter's `order by ran_at desc, id desc` (parity).
      .sort(
        (a, b) =>
          b.ranAt.localeCompare(a.ranAt) ||
          String(b.id).localeCompare(String(a.id)),
      )
      .slice(0, limit)
      .map(clone);
  }

  // ── Messaging (threads / participants / messages — #111, DEC-051) ──────────
  async saveThread(thread: Thread): Promise<void> {
    this.#threads.set(thread.id, clone(thread));
  }
  async getThread(id: ThreadId): Promise<Thread | null> {
    const t = this.#threads.get(id);
    return t ? clone(t) : null;
  }
  async saveParticipant(participant: Participant): Promise<void> {
    this.#participants.set(participant.id, clone(participant));
  }
  async listParticipantsForThread(threadId: ThreadId): Promise<Participant[]> {
    return [...this.#participants.values()]
      .filter((p) => p.threadId === threadId)
      .map(clone);
  }
  async saveMessage(message: Message): Promise<void> {
    this.#messages.set(message.id, clone(message));
  }
  async listMessagesForThread(threadId: ThreadId): Promise<Message[]> {
    return [...this.#messages.values()]
      .filter((m) => m.threadId === threadId)
      // chronological; id break matches the pg adapter's `order by created_at, id`.
      .sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) ||
          String(a.id).localeCompare(String(b.id)),
      )
      .map(clone);
  }
  async listThreadsWithMessages(): Promise<Thread[]> {
    const withMsg = new Set(
      [...this.#messages.values()].map((m) => String(m.threadId)),
    );
    return [...this.#threads.values()]
      .filter((t) => withMsg.has(String(t.id)))
      .sort((a, b) => String(a.id).localeCompare(String(b.id))) // parity: id-sorted
      .map(clone);
  }
  async listDmThreadsForCrew(crewMemberId: CrewMemberId): Promise<Thread[]> {
    const myThreadIds = new Set(
      [...this.#participants.values()]
        .filter((p) => String(p.crewMemberId) === String(crewMemberId))
        .map((p) => String(p.threadId)),
    );
    return [...this.#threads.values()]
      .filter((t) => t.kind === "dm" && myThreadIds.has(String(t.id)))
      .sort((a, b) => String(a.id).localeCompare(String(b.id))) // parity: id-sorted
      .map(clone);
  }

  // ── Doorbell read / notify state (6.6a, #116, DEC-069) ─────────────────────
  // Thread-scoped, subjectKey-keyed — byte-identical to PostgresRepository (the
  // contract pins it). A fresh Map per read so callers can't mutate the store.
  async readStateForThread(threadId: ThreadId): Promise<Map<string, string>> {
    return new Map(this.#reads.get(String(threadId)) ?? []);
  }
  async notifyStateForThread(threadId: ThreadId): Promise<Map<string, string>> {
    return new Map(this.#notifies.get(String(threadId)) ?? []);
  }
  async recordRead(threadId: ThreadId, subject: Subject, at: string): Promise<void> {
    upsertThreadState(this.#reads, threadId, subject, at);
  }
  async recordNotification(threadId: ThreadId, subject: Subject, at: string): Promise<void> {
    upsertThreadState(this.#notifies, threadId, subject, at);
  }

  // ---- Crew-facing shift changes (#769) ----

  async recordShiftChanges(records: ShiftChangeRow[]): Promise<void> {
    // Append-only, and the arrays are copied rather than aliased: the caller hands us the very
    // arrays `formShifts` built, and a store that shares them lets a later mutation upstream
    // rewrite history that has already been read.
    for (const r of records) {
      this.#shiftChanges.push({ ...r, added: [...r.added], removed: [...r.removed] });
    }
  }

  async listShiftChanges(
    shiftId: ShiftId,
    crewMemberId: CrewMemberId,
  ): Promise<ShiftChangeRow[]> {
    return this.#shiftChanges
      .filter(
        (r) => String(r.shiftId) === String(shiftId) && String(r.crewMemberId) === String(crewMemberId),
      )
      .map((r) => ({ ...r, added: [...r.added], removed: [...r.removed] }));
  }

  async shiftChangeLastSeen(
    shiftId: ShiftId,
    crewMemberId: CrewMemberId,
  ): Promise<string | null> {
    return this.#shiftChangeReads.get(`${String(shiftId)} ${String(crewMemberId)}`) ?? null;
  }

  async markShiftChangesSeen(
    shiftId: ShiftId,
    crewMemberId: CrewMemberId,
    at: string,
  ): Promise<void> {
    // Latest-wins by INSTANT, not by call order. The Postgres adapter upserts with `greatest()`
    // so two dismisses racing from two tabs cannot let the older instant win and re-raise a
    // banner already cleared; a bare `set` here would make dev and test disagree with prod on
    // exactly that race, invisibly, because nothing holds the two adapters to one behaviour
    // (`@code-review`, this branch). Nothing clears the change rows — a later change still has
    // to be able to describe the window it belongs to.
    const key = `${String(shiftId)} ${String(crewMemberId)}`;
    const prior = this.#shiftChangeReads.get(key);
    if (prior === undefined || at > prior) this.#shiftChangeReads.set(key, at);
  }

  // ── Check-in & waivers (Phase 18.1) ────────────────────────────────────────
  #waiverTemplates = new Map<string, WaiverTemplate>();
  #guests = new Map<string, Guest>();
  /** Kept apart from `#events` on purpose: the count lives on the `events` row in Postgres but
   *  is never part of the `Event` a normal read returns, and `saveEvent` never touches it. */
  #departureCounts = new Map<string, DepartureCount>();
  #checkInConfig: Partial<CheckInConfig> = {};

  async postWaiverTemplate(template: WaiverTemplate): Promise<"ok" | "date_taken"> {
    // An insert never overwrites, mirroring the Postgres `on conflict do nothing`.
    if (this.#waiverTemplates.has(template.id)) return "ok";
    // Mirrors the unique index on effective_from (issue #1137).
    if (this.#waiverInstantTaken(template.effectiveFrom, template.id)) return "date_taken";
    this.#waiverTemplates.set(template.id, clone(template));
    return "ok";
  }
  async updateWaiverTemplate(
    template: WaiverTemplate,
    now: string,
  ): Promise<"updated" | "locked" | "date_taken"> {
    // Mirrors the Postgres `where effective_from > $now`: the STORED version decides the lock.
    const stored = this.#waiverTemplates.get(template.id);
    if (!stored || stored.effectiveFrom <= now) return "locked";
    if (this.#waiverInstantTaken(template.effectiveFrom, template.id)) return "date_taken";
    this.#waiverTemplates.set(template.id, clone(template));
    return "updated";
  }
  #waiverInstantTaken(effectiveFrom: string, except: WaiverTemplateId): boolean {
    return [...this.#waiverTemplates.values()].some((t) => t.id !== except && t.effectiveFrom === effectiveFrom);
  }
  async getWaiverTemplate(id: WaiverTemplateId): Promise<WaiverTemplate | null> {
    const t = this.#waiverTemplates.get(id);
    return t ? clone(t) : null;
  }
  async listWaiverTemplates(): Promise<WaiverTemplate[]> {
    return [...this.#waiverTemplates.values()]
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))
      .map(clone);
  }
  async getCurrentWaiverTemplate(at: string): Promise<WaiverTemplate | null> {
    const inForce = [...this.#waiverTemplates.values()]
      .filter((t) => t.effectiveFrom <= at)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
    return inForce[0] ? clone(inForce[0]) : null;
  }

  // ── Trip links (Phase 18.3b) ──────────────────────────────────────────────
  #tripLinks = new Map<string, TripLink>();

  async insertTripLink(link: TripLink): Promise<void> {
    // Postgres-shaped messages on purpose: the caller's duplicate check is one predicate.
    if (this.#tripLinks.has(link.code)) {
      throw new Error('duplicate key value violates unique constraint "trip_links_pkey"');
    }
    if ([...this.#tripLinks.values()].some((l) => l.eventId === link.eventId)) {
      throw new Error('duplicate key value violates unique constraint "trip_links_event_id_key"');
    }
    this.#tripLinks.set(link.code, { ...link });
  }
  async getTripLinkByCode(code: string): Promise<TripLink | null> {
    const l = this.#tripLinks.get(code);
    return l ? { ...l } : null;
  }
  async getTripLinkForEvent(eventId: EventId): Promise<TripLink | null> {
    const l = [...this.#tripLinks.values()].find((x) => x.eventId === eventId);
    return l ? { ...l } : null;
  }

  async saveGuests(guests: readonly Guest[]): Promise<void> {
    for (const g of guests) if (!this.#guests.has(g.id)) this.#guests.set(g.id, clone(g));
  }
  async listGuestsForEvent(eventId: EventId): Promise<Guest[]> {
    return [...this.#guests.values()].filter((g) => g.eventId === eventId).map(clone);
  }
  async listGuestsForReservation(reservationId: ReservationId): Promise<Guest[]> {
    return [...this.#guests.values()].filter((g) => g.reservationId === reservationId).map(clone);
  }
  async setGuestCheckIn(
    guestId: GuestId,
    checkIn: { at: string; by: CrewMemberId } | null,
  ): Promise<void> {
    const g = this.#guests.get(guestId);
    if (!g) return;
    const next: Guest = { ...g };
    if (checkIn) next.checkedIn = { ...checkIn };
    else delete next.checkedIn;
    this.#guests.set(guestId, next);
  }
  async checkInGuestIfRoom(
    eventId: EventId,
    guestId: GuestId,
    checkIn: { at: string; by: CrewMemberId },
    limit: number,
  ): Promise<"ok" | "full" | "not_found"> {
    // No await between the count and the write, so two calls cannot interleave here — the
    // serialization Postgres gets from the row lock.
    const g = this.#guests.get(guestId);
    if (!g || g.eventId !== eventId) return "not_found";
    if (g.checkedIn) return "ok";
    const aboard = [...this.#guests.values()].filter((x) => x.eventId === eventId && x.checkedIn).length;
    if (aboard >= limit) return "full";
    this.#guests.set(guestId, { ...g, checkedIn: { ...checkIn } });
    return "ok";
  }

  async setDepartureCount(eventId: EventId, count: DepartureCount): Promise<void> {
    this.#departureCounts.set(eventId, { ...count });
  }
  async getDepartureCount(eventId: EventId): Promise<DepartureCount | null> {
    const c = this.#departureCounts.get(eventId);
    return c ? { ...c } : null;
  }
  async listDeparturesCountedAboveCheckedIn(): Promise<CountedAboveCheckedIn[]> {
    const ticked = new Map<string, number>();
    for (const g of this.#guests.values()) {
      if (g.checkedIn) ticked.set(g.eventId, (ticked.get(g.eventId) ?? 0) + 1);
    }
    // Postgres orders by the events row (`date desc, time desc, id`); a count with no events row
    // cannot exist there, and sorts last here.
    const sortKey = (id: string): string => {
      const e = this.#events.get(id as EventId);
      return e ? `${e.date} ${e.time}` : "";
    };
    return [...this.#departureCounts.entries()]
      .filter(([id, c]) => c.pax > (ticked.get(id) ?? 0))
      .sort(([a], [b]) => sortKey(b).localeCompare(sortKey(a)) || a.localeCompare(b))
      .map(([id, c]) => ({ eventId: id as EventId, count: { ...c }, checkedIn: ticked.get(id) ?? 0 }));
  }

  // ── Reminder send records (Phase 18.7) ────────────────────────────────────
  /** Keyed like the Postgres primary key: booking, trip date, day count. */
  #waiverReminders = new Map<string, WaiverReminder>();
  #reminderKey = (reservationId: ReservationId, tripDate: string, daysBefore: number): string =>
    JSON.stringify([reservationId, tripDate, daysBefore]);

  async claimWaiverReminder(reminder: WaiverReminder): Promise<boolean> {
    // Mirrors `on conflict do nothing … returning`: a window already claimed is not this caller's.
    const key = this.#reminderKey(reminder.reservationId, reminder.tripDate, reminder.daysBefore);
    if (this.#waiverReminders.has(key)) return false;
    this.#waiverReminders.set(key, { ...reminder });
    return true;
  }
  async releaseWaiverReminder(reservationId: ReservationId, tripDate: string, daysBefore: number): Promise<void> {
    this.#waiverReminders.delete(this.#reminderKey(reservationId, tripDate, daysBefore));
  }
  async listWaiverRemindersForReservation(reservationId: ReservationId): Promise<WaiverReminder[]> {
    return [...this.#waiverReminders.values()]
      .filter((r) => r.reservationId === reservationId)
      .sort((a, b) => a.sentAt.localeCompare(b.sentAt))
      .map((r) => ({ ...r }));
  }

  async getCheckInConfig(): Promise<CheckInConfig> {
    return normalizeCheckInConfig(this.#checkInConfig);
  }
  async setCheckInConfig(patch: Partial<CheckInConfig>, _at: string): Promise<void> {
    this.#checkInConfig = { ...this.#checkInConfig, ...patch };
  }

  // ── Rate limiting (Phase 18.3a, DEC-189) ──────────────────────────────────
  #rateLimitHits = new Map<string, { expiresAt: string; hits: number }>();
  #rateLimitRefusals = new Map<string, RateLimitRefusal>();

  async incrementRateLimit(
    bucket: string,
    key: string,
    windowStart: string,
    expiresAt: string,
    now: string,
  ): Promise<number> {
    // Mirrors the Postgres sweep-then-upsert: every ended window goes, then this one counts.
    for (const [k, row] of this.#rateLimitHits) if (row.expiresAt <= now) this.#rateLimitHits.delete(k);
    const id = JSON.stringify([bucket, key, windowStart]);
    const hits = (this.#rateLimitHits.get(id)?.hits ?? 0) + 1;
    this.#rateLimitHits.set(id, { expiresAt, hits });
    return hits;
  }
  async recordRateLimitRefusal(r: RateLimitRefusal, now: string): Promise<void> {
    for (const [k, row] of this.#rateLimitRefusals) if (row.expiresAt <= now) this.#rateLimitRefusals.delete(k);
    const id = JSON.stringify([r.bucket, r.key, r.windowStart]);
    const prior = this.#rateLimitRefusals.get(id);
    const max = (a: string, b: string) => (a > b ? a : b);
    this.#rateLimitRefusals.set(
      id,
      prior
        ? {
            ...prior,
            hits: Math.max(prior.hits, r.hits),
            refused: Math.max(prior.refused, r.refused),
            firstRefusedAt: prior.firstRefusedAt < r.firstRefusedAt ? prior.firstRefusedAt : r.firstRefusedAt,
            lastRefusedAt: max(prior.lastRefusedAt, r.lastRefusedAt),
            expiresAt: max(prior.expiresAt, r.expiresAt),
          }
        : { ...r },
    );
  }
  async listRateLimitRefusals(): Promise<RateLimitRefusal[]> {
    return [...this.#rateLimitRefusals.values()]
      .sort((a, b) => a.windowStart.localeCompare(b.windowStart) || a.key.localeCompare(b.key))
      .map((r) => ({ ...r }));
  }
}
