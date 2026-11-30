/**
 * Postgres repository adapter (DEC-020, DEC-DATA-1).
 *
 * The durable `Repository` implementation the app runs on. Plain SQL over
 * node-postgres — no ORM, so the DDL (db/migrations) stays the source of truth
 * and portable to any hosted Postgres. The in-memory adapter remains the fast
 * test double for the domain; this one is exercised by the shared contract suite
 * (repository-contract.ts) which both adapters must pass identically.
 *
 * Mapping notes mirror the DDL: date/time domain fields are `text` (ISO strings,
 * round-tripped verbatim — no coercion divergence from the in-memory double);
 * array/nested fields are `jsonb` (node-pg serializes JS objects/arrays for write
 * and parses them on read). Optional domain fields are omitted (not set to
 * `undefined`) on read — `exactOptionalPropertyTypes`.
 */
import pg from "pg";
import { pgConnectionConfig } from "../config/db-ssl.js";
import { logSwallowed } from "../log.js";
import type {
  Admin,
  AddOn,
  Customer,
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
  GratuityKindConfig,
  GustoIdentity,
  Location,
  LoginCode,
  CalendarFeed,
  CancelledBy,
  Offering,
  OfferingSchedule,
  NewRefundRecord,
  Payment,
  PriceVariation,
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
import { asId } from "../domain/ids.js";
import { subjectKey } from "../domain/subject.js";
import type {
  AddOnId,
  CustomerId,
  AskId,
  BlockId,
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
import type { ImportRunId } from "../domain/ids.js";
import type {
  ImportItemAtRun,
  ImportRun,
  ImportRunItem,
  ImportRunItemKind,
  ImportRunSource,
  ImportRunSummary,
} from "../import/import-audit.js";
import type {
  Message,
  MessageSenderKind,
  Participant,
  Thread,
  ThreadKind,
} from "../messaging/entities.js";
import type { ThreadId } from "../domain/ids.js";
import {
  BALANCE_RETRY_DAYS_KEY,
  DEPOSIT_CENTS_KEY,
  PAYMENT_CONFIG_DEFAULTS,
  parseBalanceRetryDays,
  parseDepositCents,
  type PaymentConfig,
} from "../reservations/payment-config.js";
import { BOOKING_CUTOFF_KEY, parseBookingCutoffHours } from "../reservations/booking-cutoff.js";
import type { CanonicalPhone } from "../customers/identity.js";
import { CONTACT_PHONE_KEY, parseContactPhone } from "../reservations/contact-phone.js";
import { XOLA_TRIP_MINUTES, eventHoldMinutes, minutesOfDay } from "../reservations/hull-busy.js";
import type { ConfirmPatch } from "../reservations/write-booking.js";
import type { FailureWindow, Repository, ShiftChangeRow } from "../ports/repository.js";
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

/** Add `key: value` only when value is non-null — keeps optional fields absent. */
function opt<K extends string, V>(
  key: K,
  value: V | null,
): Partial<Record<K, V>> {
  return value === null || value === undefined
    ? {}
    : ({ [key]: value } as Record<K, V>);
}

// ── Row → domain mappers ────────────────────────────────────────────────────


const toRoleType = (r: any): RoleType => ({
  id: asId<"RoleTypeId">(r.id),
  tenantId: asId<"TenantId">(r.tenant_id),
  name: r.name,
});

const toAdmin = (r: any): Admin => ({
  id: r.id,
  handle: r.handle,
  name: r.name,
  active: r.active,
  createdAt: r.created_at,
  deactivatedAt: r.deactivated_at ?? null,
});

const toAddOn = (r: any): AddOn => ({
  id: asId<"AddOnId">(r.id),
  tenantId: asId<"TenantId">(r.tenant_id),
  label: r.label,
  type: r.type,
  amountCents: r.amount_cents,
  required: r.required,
  active: r.active,
});

const toCustomer = (r: any): Customer => ({
  id: asId<"CustomerId">(r.id),
  displayCode: r.display_code,
  name: r.name,
  phoneE164: r.phone_e164,
  createdAt: r.created_at,
  active: r.active,
  ...opt("email", r.email),
  ...opt("notes", r.notes),
});

const toBookingCode = (r: any): BookingCode => ({
  code: r.code,
  reservationId: asId<"ReservationId">(r.reservation_id),
  createdAt: r.created_at,
  ...opt("expiresAt", r.expires_at),
  ...opt("revokedAt", r.revoked_at),
});

const toVessel = (r: any): Vessel => ({
  id: asId<"VesselId">(r.id),
  name: r.name,
  coiMaxPax: r.coi_max_pax,
  ...opt("hue", r.hue),
  ...opt("homeLocationId", r.home_location_id ? asId<"LocationId">(r.home_location_id) : null),
  ...opt("notes", r.notes),
  manning: (r.manning as { roleTypeId: string; count: number }[]).map((m) => ({
    roleTypeId: asId<"RoleTypeId">(m.roleTypeId),
    count: m.count,
  })),
});

const toCrew = (r: any): CrewMember => ({
  id: asId<"CrewMemberId">(r.id),
  name: r.name,
  phone: r.phone,
  ratings: (r.ratings as string[]).map((x) => asId<"RoleTypeId">(x)),
  status: r.status,
  reliabilityScore: r.reliability_score,
  ...opt("email", r.email),
  ...opt("manualBoost", r.manual_boost),
  ...opt("manualFloor", r.manual_floor),
  ...opt("protocolOverride", r.protocol_override),
  ...(r.gusto != null ? { gusto: r.gusto as GustoIdentity } : {}),
  // Optional like the fields above — omitted (not []) when the crew member has no
  // recurring days off, so absence round-trips (the DB column defaults to []).
  ...((r.weekdays_off as number[] | null)?.length
    ? { weekdaysOff: r.weekdays_off as number[] }
    : {}),
});

const toCredential = (r: any): Credential => ({
  id: asId<"CredentialId">(r.id),
  crewMemberId: asId<"CrewMemberId">(r.crew_member_id),
  type: r.type,
  expiry: r.expiry,
  ...opt("identifier", r.identifier),
});

const toPto = (r: any): PtoWindow => ({
  id: asId<"PtoWindowId">(r.id),
  crewMemberId: asId<"CrewMemberId">(r.crew_member_id),
  start: r.start_date,
  end: r.end_date,
});

const toTimePunch = (r: any): TimePunch => ({
  id: asId<"TimePunchId">(r.id),
  crewMemberId: asId<"CrewMemberId">(r.crew_member_id),
  inAt: r.in_at,
  outAt: r.out_at ?? null,
  shiftId: r.shift_id ? asId<"ShiftId">(r.shift_id) : null,
  origin: r.origin,
  adminEditedAt: r.admin_edited_at ?? null,
});

const toTimePunchEdit = (r: any): TimePunchEdit => ({
  id: asId<"TimePunchEditId">(r.id),
  timePunchId: asId<"TimePunchId">(r.time_punch_id),
  actorKind: r.actor_kind,
  actorId: asId<"CrewMemberId">(r.actor_id),
  at: r.at,
  action: r.action,
  fromInAt: r.from_in_at ?? null,
  fromOutAt: r.from_out_at ?? null,
  toInAt: r.to_in_at ?? null,
  toOutAt: r.to_out_at ?? null,
  reason: r.reason ?? "",
});

const toEvent = (r: any): Event => ({
  id: asId<"EventId">(r.id),
  vesselId: asId<"VesselId">(r.vessel_id),
  date: r.date,
  time: r.time,
  capacity: r.capacity,
  status: r.status,
  source: r.source,
  ...opt("dock", r.dock),
  ...opt("price", r.price),
  ...opt("durationMinutes", r.duration_minutes),
  ...opt("holdMinutes", r.hold_minutes),
});

const toOffering = (r: any): Offering => ({
  id: asId<"OfferingId">(r.id),
  tenantId: asId<"TenantId">(r.tenant_id),
  name: r.name,
  status: r.status,
  vesselIds: (r.vessel_ids as string[]).map((x) => asId<"VesselId">(x)),
  locationId: asId<"LocationId">(r.location_id),
  schedule: r.schedule as OfferingSchedule, // jsonb → object (node-pg parses)
  basePriceCents: r.base_price_cents,
  priceVariations: r.price_variations as PriceVariation[], // jsonb
  ...opt("includedGuestCount", r.included_guest_count),
  extraGuestPriceCents: r.extra_guest_price_cents,
  ...opt("description", r.description),
  ...opt("tripLengthMinutes", r.trip_length_minutes),
  ...opt("holdMinutes", r.hold_minutes),
  ...opt("arriveBeforeMinutes", r.arrive_before_minutes),
  ...(r.gratuity_kinds != null ? { gratuityKinds: r.gratuity_kinds as GratuityKindConfig[] } : {}),
  ...(r.add_on_ids != null
    ? { addOnIds: (r.add_on_ids as string[]).map((x) => asId<"AddOnId">(x)) }
    : {}),
});

const toLocation = (r: any): Location => ({
  id: asId<"LocationId">(r.id),
  name: r.name,
  pickupDescription: r.pickup_description,
  routeDescription: r.route_description,
  ...opt("pickupLink", r.pickup_link),
});

const toBlock = (r: any): Block => {
  switch (r.kind) {
    case "location":
      return {
        id: asId<"BlockId">(r.id),
        kind: "location",
        locationId: asId<"LocationId">(r.location_id),
        date: r.date,
        startTime: r.start_time,
        endTime: r.end_time,
        ...opt("note", r.note),
      };
    case "vessel":
      return {
        id: asId<"BlockId">(r.id),
        kind: "vessel",
        vesselId: asId<"VesselId">(r.vessel_id),
        startDate: r.start_date,
        endDate: r.end_date,
        ...opt("note", r.note),
      };
    case "vesselHold":
      return {
        id: asId<"BlockId">(r.id),
        kind: "vesselHold",
        vesselId: asId<"VesselId">(r.vessel_id),
        date: r.date,
        time: r.time,
        ...opt("note", r.note),
      };
    default:
      throw new Error(`unknown block kind: ${String(r.kind)}`);
  }
};

const toReservation = (r: any): Reservation => ({
  id: asId<"ReservationId">(r.id),
  // Null while pending (§2.8.2) — the column dropped NOT NULL in 14.2.
  eventId: r.event_id === null ? null : asId<"EventId">(r.event_id),
  source: r.source,
  customerName: r.customer_name,
  partySize: r.party_size,
  status: r.status,
  ...opt("email", r.email),
  ...opt("phone", r.phone),
  ...opt("extrasCents", r.extras_cents),
  ...opt("updatedAt", r.updated_at),
  ...opt<"customerId", CustomerId>("customerId", r.customer_id ?? null),
  ...opt("cancelledBy", r.cancelled_by),
  // The slot a pending row names (14.4, §2.8.2) — null on every row written before it.
  ...opt<"vesselId", VesselId>("vesselId", r.vessel_id === null ? null : asId<"VesselId">(r.vessel_id)),
  ...opt("date", r.date),
  ...opt("time", r.time),
  ...opt<"offeringId", OfferingId>("offeringId", r.offering_id === null ? null : asId<"OfferingId">(r.offering_id)),
  ...opt("reservedAt", r.reserved_at),
  ...opt("holderToken", r.holder_token),
  ...opt("paymentIntentIds", r.payment_intent_ids),
  // Not `opt` (15.9): the column is `not null default 0`, so a stored row always has a number and
  // the in-memory double is held to the same promise by the contract. `?? 0` covers a row selected
  // by a query written before the column existed, not a real absence.
  checkoutAttempts: r.checkout_attempts ?? 0,
  ...opt("holdMinutes", r.hold_minutes),
  ...opt("tripMinutes", r.trip_minutes),
  ...opt("invoice", r.booking_invoice),
  ...opt("confirmationSentAt", r.confirmation_sent_at),
  // The reconciler is done with this checkout (issue #1236): written only by `markPaymentChecked`.
  ...opt("paymentCheckedAt", r.payment_checked_at),
  // When the confirmation first failed (issue #1239): written only by `markConfirmationFailed`.
  ...opt("confirmationFailedAt", r.confirmation_failed_at),
  // The deposit (issue #1250): null on every row with no balance.
  ...opt("balanceDueAt", r.balance_due_at),
  ...opt("balanceReleaseAt", r.balance_release_at),
  ...opt("stripeCustomerId", r.stripe_customer_id),
  ...opt("stripePaymentMethodId", r.stripe_payment_method_id),
  // The booking's one balance PaymentIntent (issue #1254).
  ...opt("balancePaymentIntentId", r.balance_payment_intent_id),
});

/**
 * Every writable `reservations` column, in ONE order, paired with `reservationValues` below.
 * Two inserts write this table (`saveReservation`, `savePendingIfHullFree`) and one update
 * flips a row (`bookPendingIfHullFree`); before 14.4 each carried its own column list and the
 * 14.4 columns would have been a fourth place for them to drift apart. `id` first is
 * load-bearing: the pending-write insert and the flip both refer to it as `$1`.
 *
 * **Not here, by design:** `checkout_attempts` (15.9), and `stripe_customer_id` and
 * `stripe_payment_method_id` (issue #1250), and `balance_payment_intent_id` (issue #1254), and
 * `payment_checked_at` (issue #1236, written only by `markPaymentChecked`), and
 * `confirmation_failed_at` (issue #1239, written only by `markConfirmationFailed` and
 * `clearConfirmationFailed`). The customer
 * is written once by `recordCheckoutAttempt`, the saved card by the confirm flip and the balance intent
 * by `saveBalancePaymentIntentId`, so no whole-row upsert of a stale copy can clear any of them.
 * The balance dates ARE here: they are frozen with the invoice and re-frozen with it.
 */
const RESERVATION_COLUMNS = [
  "id",
  "event_id",
  "customer_name",
  "party_size",
  "email",
  "phone",
  "status",
  "updated_at",
  "source",
  "extras_cents",
  "customer_id",
  "cancelled_by",
  "vessel_id",
  "date",
  "time",
  "offering_id",
  "reserved_at",
  "holder_token",
  "payment_intent_ids",
  "hold_minutes",
  "trip_minutes",
  "booking_invoice",
  "confirmation_sent_at",
  "balance_due_at",
  "balance_release_at",
] as const;

/** The values for `RESERVATION_COLUMNS`, same order. `eventId` overridable — the booking write
 *  reconciles it to the row that actually backs the slot. */
function reservationValues(r: Reservation, eventId: EventId | null = r.eventId): unknown[] {
  return [
    r.id,
    eventId,
    r.customerName,
    r.partySize,
    r.email ?? null,
    r.phone ?? null,
    r.status,
    r.updatedAt ?? null,
    r.source,
    r.extrasCents ?? null,
    r.customerId ?? null,
    r.cancelledBy ?? null,
    r.vesselId ?? null,
    r.date ?? null,
    r.time ?? null,
    r.offeringId ?? null,
    r.reservedAt ?? null,
    r.holderToken ?? null,
    r.paymentIntentIds ?? null,
    r.holdMinutes ?? null,
    r.tripMinutes ?? null,
    r.invoice ?? null,
    r.confirmationSentAt ?? null,
    r.balanceDueAt ?? null,
    r.balanceReleaseAt ?? null,
  ];
}

/** `$1,$2,…,$n`. */
function placeholders(n: number): string {
  return Array.from({ length: n }, (_, i) => `$${i + 1}`).join(",");
}

/**
 * The SQL twin of `eventHoldMinutes`: how long an `events` row holds its boat — its hold minutes,
 * else its trip time, else the standing length in `standingParam` (issue #1238). Both event
 * overlap checks build their measure from it, so the order is written once in SQL.
 */
function eventHoldMinutesSql(standingParam: string): string {
  return `coalesce(hold_minutes, duration_minutes, ${standingParam}::int)`;
}

/**
 * "Is any LIVE pending row on this hull-day in the way of `[$3, $3 + $4)`?" — the SQL twin of
 * `pendingIntervalsFor`, used by both writes. Params, in order:
 *   $1 vessel_id · $2 date · $3 candidate start (minutes) · $4 candidate length (minutes) ·
 *   $5 pendingLiveSince (ISO) · $6 the caller's own-row key
 * Live = `pending` and (admin-source or reserved after $5) — `isLivePending`, in SQL. Each rival
 * is measured by ITS OWN `hold_minutes` (DEC-161). A row with no hold minutes or an unreadable
 * time is in the way of everything on its day — same posture as `hull-busy.ts`: bad data costs
 * a slot, never a double-booked boat.
 *
 * Two exemptions, both by column, both NULL-safe: `id` = $6 (the row a confirm is flipping, which
 * is itself a live pending row on this hull and would otherwise refuse its own booking) and
 * `holder_token` = $7 (the asker's earlier same-session attempts, §2.8.5). The pending write
 * passes a NULL $6 — its candidate is not inserted yet, so there is no own row to exclude by id.
 *
 * **The NULL-safety is load-bearing.** The 14.4 version was `not (holder_token is not null and
 * holder_token = $6)`, which is `NULL` when $6 is NULL, and a `NULL` in an `and` chain drops the
 * row exactly as if it were exempt — so a cookie-less asker (no token, the ordinary path)
 * exempted every rival that HAD one and oversold the hull. Each arm here is guarded by `$n is not
 * null` and compares with `is distinct from`, which never returns NULL: a missing key exempts
 * nothing, a present key exempts only an exact match.
 */
function pendingOverlapSql(): string {
  return `select 1 from reservations
     where vessel_id = $1
       and date = $2
       and status = 'pending'
       and (source = 'admin' or (reserved_at is not null and reserved_at > $5))
       and not (
         ($6::text is not null and id is not distinct from $6::text)
         or ($7::text is not null and holder_token is not distinct from $7::text)
       )
       and (
         time !~ '^[0-9]{1,2}:[0-9]{2}$' or hold_minutes is null
         or (
           (split_part(time, ':', 1)::int * 60 + split_part(time, ':', 2)::int) < $3::int + $4::int
           and (split_part(time, ':', 1)::int * 60 + split_part(time, ':', 2)::int + hold_minutes) > $3::int
         )
       )
     limit 1`;
}

const toBalanceAttempt = (r: any): BalanceChargeAttempt => ({
  reservationId: asId<"ReservationId">(r.reservation_id),
  attempt: r.attempt,
  attemptedAt: r.attempted_at,
  ...opt("outcome", r.outcome),
  ...opt("declineCode", r.decline_code),
});

const toRefundLeg = (r: any): RefundLeg => ({
  paymentIntentId: r.payment_intent_id,
  cents: r.cents,
  ...opt("paymentId", r.payment_id === null ? null : asId<"PaymentId">(r.payment_id)),
  ...opt("refundedTotalCents", r.refunded_total_cents),
  ...opt("refundId", r.refund_id),
  ...opt("outcome", r.outcome as NonNullable<RefundLeg["outcome"]> | null),
  ...opt("failedAt", r.failed_at),
});

const toRefundRecord = (r: any, legs: RefundLeg[]): RefundRecord => ({
  id: asId<"RefundRecordId">(r.id),
  reservationId: asId<"ReservationId">(r.reservation_id),
  reason: r.reason,
  actorKind: r.actor_kind,
  askedCents: r.asked_cents,
  movedCents: r.moved_cents,
  state: r.state,
  createdAt: r.created_at,
  claimedAt: r.claimed_at,
  legs,
  ...opt("actorId", r.actor_id),
  ...opt("quotedCents", r.quoted_cents),
  ...opt("expectedRefundedCents", r.expected_refunded_cents),
  ...opt("shortReason", r.short_reason),
  ...opt("finishedAt", r.finished_at),
  ...opt("noticeClaimedAt", r.notice_claimed_at),
  ...opt("noticeSentAt", r.notice_sent_at),
});

/** The bind values of `insert into refund_records`, in column order (`$9` is also `claimed_at`). */
const refundRecordValues = (r: NewRefundRecord): unknown[] => [
  r.id,
  r.reservationId,
  r.reason,
  r.actorKind,
  r.actorId ?? null,
  r.askedCents,
  r.quotedCents ?? null,
  r.expectedRefundedCents ?? null,
  r.createdAt,
];

/** Insert a record's legs in order, on the caller's transaction. */
async function insertRefundLegs(client: pg.PoolClient, recordId: RefundRecordId, legs: RefundLeg[]): Promise<void> {
  for (const [position, l] of legs.entries()) {
    await client.query(
      `insert into refund_legs
         (record_id, payment_intent_id, position, payment_id, cents, refunded_total_cents, refund_id, outcome, failed_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        recordId,
        l.paymentIntentId,
        position,
        l.paymentId ?? null,
        l.cents,
        l.refundedTotalCents ?? null,
        l.refundId ?? null,
        l.outcome ?? null,
        l.failedAt ?? null,
      ],
    );
  }
}

const toPayment = (r: any): Payment => ({
  id: asId<"PaymentId">(r.id),
  reservationId: asId<"ReservationId">(r.reservation_id),
  method: r.method,
  kind: r.kind,
  amountCents: r.amount_cents,
  taxCents: r.tax_cents,
  currency: r.currency,
  status: r.status,
  createdAt: r.created_at,
  ...opt("gratuityCents", r.gratuity_cents),
  ...opt("serviceFeeCents", r.service_fee_cents),
  ...opt("flexCents", r.flex_cents),
  ...opt("stripeCheckoutSessionId", r.stripe_checkout_session_id),
  ...opt("stripePaymentIntentId", r.stripe_payment_intent_id),
  ...opt("receiptUrl", r.receipt_url),
  ...opt("refundedCents", r.refunded_cents),
});

const toGratuity = (r: any): Gratuity => ({
  id: asId<"GratuityId">(r.id),
  eventId: asId<"EventId">(r.event_id),
  reservationId: asId<"ReservationId">(r.reservation_id),
  kind: r.kind,
  amountCents: r.amount_cents,
  createdAt: r.created_at,
  ...opt("bps", r.bps),
  ...opt("stripeCheckoutSessionId", r.stripe_checkout_session_id),
});

const toShift = (r: any): Shift => ({
  id: asId<"ShiftId">(r.id),
  vesselId: asId<"VesselId">(r.vessel_id),
  date: r.date,
  state: r.state,
  eventIds: (r.event_ids as string[]).map((x) => asId<"EventId">(x)),
  ...opt("splitCutTime", r.split_cut_time),
  // #740. NULL → key ABSENT → `undefined`, which `form-shifts.ts` reads as "unknown" and does
  // not treat as a change. That is what stops every pre-migration row announcing a retime it
  // never had, on the first form after deploy. Do not "helpfully" default this to null.
  ...opt("earliestStart", r.earliest_start),
});

const toSeat = (r: any): Seat => ({
  id: asId<"SeatId">(r.id),
  shiftId: asId<"ShiftId">(r.shift_id),
  role: asId<"RoleTypeId">(r.role),
  kind: r.kind,
  state: r.state,
  ...opt("assignedCrewMemberId", r.assigned_crew_member_id),
  ...opt("acquiredVia", r.acquired_via),
  ...opt("override", r.override),
});

const toAsk = (r: any): Ask => ({
  id: asId<"AskId">(r.id),
  seatId: asId<"SeatId">(r.seat_id),
  crewMemberId: asId<"CrewMemberId">(r.crew_member_id),
  channel: r.channel,
  sentAt: r.sent_at,
  ...opt("respondedAt", r.responded_at),
  ...opt("response", r.response),
  ...opt("type", r.type),
  ...opt("decisionBy", r.decision_by),
});

const toLoginCode = (r: any): LoginCode => ({
  subjectKind: r.subject_kind,
  subjectId: r.subject_id,
  codeHash: r.code_hash,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  attempts: r.attempts,
  ...opt("failedSince", r.failed_since),
  ...opt("failedInWindow", r.failed_in_window),
  ...opt("consumedAt", r.consumed_at),
});

const toCalendarFeed = (r: any): CalendarFeed => ({
  crewMemberId: asId<"CrewMemberId">(r.crew_member_id),
  tokenHash: r.token_hash,
  createdAt: r.created_at,
  ...opt("lastPolledAt", r.last_polled_at),
});

const toReliability = (r: any): ReliabilityEvent => ({
  id: asId<"ReliabilityEventId">(r.id),
  crewMemberId: asId<"CrewMemberId">(r.crew_member_id),
  type: r.type,
  timestamp: r.timestamp,
  metadata: r.metadata,
});

const toAudit = (r: any): AuditEvent => ({
  id: asId<"AuditEventId">(r.id),
  crewMemberId: asId<"CrewMemberId">(r.crew_member_id),
  actorKind: r.actor_kind,
  ...(r.actor_id != null ? { actorId: r.actor_id } : {}),
  type: r.type,
  timestamp: r.timestamp,
  metadata: r.metadata,
});

const toTrail = (r: any): TrailEvent => ({
  id: asId<"TrailEventId">(r.id),
  ...(r.reservation_id != null ? { reservationId: asId<"ReservationId">(r.reservation_id) } : {}),
  ...(r.payment_intent_id != null
    ? { paymentIntentId: asId<"PaymentIntentId">(r.payment_intent_id) }
    : {}),
  actorKind: r.actor_kind,
  ...(r.actor_id != null ? { actorId: r.actor_id } : {}),
  type: r.type,
  timestamp: r.timestamp,
  metadata: r.metadata,
});

const toSmsConsent = (r: any): SmsConsent => ({
  id: asId<"SmsConsentId">(r.id),
  crewMemberId: asId<"CrewMemberId">(r.crew_member_id),
  email: r.email,
  phone: r.phone ?? null,
  disclosureVersion: r.disclosure_version,
  disclosureText: r.disclosure_text,
  consentedAt: r.consented_at,
});

const toGuestContact = (r: any): GuestContact => ({
  reservationId: asId<"ReservationId">(r.reservation_id),
  shiftId: asId<"ShiftId">(r.shift_id),
  contactedBy: r.contacted_by,
  contactedByName: r.contacted_by_name,
  contactedAt: r.contacted_at,
});

const toImportRun = (r: any): ImportRun => ({
  id: asId<"ImportRunId">(r.id),
  source: r.source as ImportRunSource,
  ranAt: r.ran_at,
  window: { start: r.window_start, end: r.window_end },
  // Default the jsonb summary's list fields that post-date some persisted runs, so
  // `.length`/`.map()` on a historical run never throws: `splitDaysChanged` (DEC-083,
  // #206 review) and `bookedNoBoat` (#338). Normalize here — the one read seam — so
  // no per-caller guard is needed (the type can stay required).
  summary: {
    ...r.summary,
    splitDaysChanged: r.summary.splitDaysChanged ?? [],
    bookedNoBoat: r.summary.bookedNoBoat ?? [],
  } as ImportRunSummary, // jsonb → object (node-pg parses)
});

const toImportRunItem = (r: any): ImportRunItem => ({
  id: asId<"ImportRunItemId">(r.id),
  runId: asId<"ImportRunId">(r.run_id),
  kind: r.kind as ImportRunItemKind,
  refId: r.ref_id,
  label: r.label, // text NULL → null (label is `string | null`, not optional)
});

const toThread = (r: any): Thread => ({
  id: asId<"ThreadId">(r.id),
  tenantId: asId<"TenantId">(r.tenant_id),
  kind: r.kind as ThreadKind,
  scopeRef: r.scope_ref, // text NULL → null (scopeRef is `string | null`, not optional)
  createdAt: r.created_at,
});

const toParticipant = (r: any): Participant => ({
  id: asId<"ParticipantId">(r.id),
  threadId: asId<"ThreadId">(r.thread_id),
  crewMemberId: asId<"CrewMemberId">(r.crew_member_id),
});

const toMessage = (r: any): Message => ({
  id: asId<"MessageId">(r.id),
  threadId: asId<"ThreadId">(r.thread_id),
  senderId: r.sender_id,
  senderKind: r.sender_kind as MessageSenderKind,
  body: r.body,
  createdAt: r.created_at,
  priority: r.priority, // native boolean (0010) — pg returns a JS boolean
});


export class PostgresRepository implements Repository {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /**
   * Build a pool from a connection string (caller owns `close`).
   *
   * **The TLS config is applied HERE, not by the caller.** It used to be the
   * caller's job, and exactly one of eighteen callers did it — `app/lib/repo.ts`.
   * The other seventeen (`db:admin`, `db:crew`, `db:pay`, `db:seed:fleet`, every
   * seed, the e2e fixtures) built a bare pool, which is fine against a local
   * Postgres and against Neon's publicly-chained certificate, and refuses against
   * Crunchy Bridge with `no pg_hba.conf entry ... no encryption` — an error that
   * reads like an IP allowlist and is not one.
   *
   * Nothing surfaced for the whole Neon → Crunchy cutover (#960) because none of
   * those seventeen run in the request path; they are terminal scripts, so the
   * first one to be pointed at production failed at the worst possible moment.
   * Putting the trust decision inside the constructor is what stops the next
   * caller getting it wrong by writing the obvious thing.
   */
  static fromConnectionString(connectionString: string): PostgresRepository {
    return new PostgresRepository(new pg.Pool(pgConnectionConfig(connectionString)));
  }

  /** Release the pool. The app holds one repository for its lifetime. */
  async close(): Promise<void> {
    await this.#pool.end();
  }

  // ── Role types ─────────────────────────────────────────────────────────────
  async saveRoleType(r: RoleType): Promise<void> {
    await this.#pool.query(
      `insert into role_types(id, tenant_id, name) values ($1,$2,$3)
       on conflict (id) do update set tenant_id=excluded.tenant_id, name=excluded.name`,
      [r.id, r.tenantId, r.name],
    );
  }
  async getRoleType(id: RoleTypeId): Promise<RoleType | null> {
    const { rows } = await this.#pool.query(
      "select * from role_types where id=$1",
      [id],
    );
    return rows[0] ? toRoleType(rows[0]) : null;
  }
  async listRoleTypes(tenantId: TenantId): Promise<RoleType[]> {
    const { rows } = await this.#pool.query(
      "select * from role_types where tenant_id=$1",
      [tenantId],
    );
    return rows.map(toRoleType);
  }
  async listAllRoleTypes(): Promise<RoleType[]> {
    const { rows } = await this.#pool.query("select * from role_types");
    return rows.map(toRoleType);
  }

  // ── Add-ons (first-class sellable extras — #491) ───────────────────────────
  async saveAddOn(a: AddOn): Promise<void> {
    await this.#pool.query(
      `insert into add_ons(id, tenant_id, label, type, amount_cents, required, active)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (id) do update set
         tenant_id=excluded.tenant_id, label=excluded.label, type=excluded.type,
         amount_cents=excluded.amount_cents, required=excluded.required, active=excluded.active`,
      [a.id, a.tenantId, a.label, a.type, a.amountCents, a.required, a.active],
    );
  }
  async getAddOn(id: AddOnId): Promise<AddOn | null> {
    const { rows } = await this.#pool.query("select * from add_ons where id=$1", [id]);
    return rows[0] ? toAddOn(rows[0]) : null;
  }
  async listAddOns(): Promise<AddOn[]> {
    const { rows } = await this.#pool.query("select * from add_ons");
    return rows.map(toAddOn);
  }

  // ── Customers (contact records — 12.12b, DEC-132) ──────────────────────────
  // `customers` is the FIRST table in this schema with real constraints (DEC-131): UNIQUE on
  // phone_e164 + display_code, and reservations.customer_id carries an FK. The in-memory double
  // enforces none of that on purpose — see its note. Where the constraint is semantic, it is
  // exposed through the port as a typed result rather than a leaked driver error.
  async saveCustomer(c: Customer): Promise<void> {
    await this.#pool.query(
      `insert into customers(id, display_code, name, phone_e164, email, created_at, notes, active)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (id) do update set
         display_code=excluded.display_code, name=excluded.name, phone_e164=excluded.phone_e164,
         email=excluded.email, created_at=excluded.created_at, notes=excluded.notes,
         active=excluded.active`,
      [c.id, c.displayCode, c.name, c.phoneE164, c.email ?? null, c.createdAt, c.notes ?? null, c.active],
    );
  }
  async getCustomer(id: CustomerId): Promise<Customer | null> {
    const { rows } = await this.#pool.query("select * from customers where id=$1", [id]);
    return rows[0] ? toCustomer(rows[0]) : null;
  }
  async getCustomerByPhone(phoneE164: string): Promise<Customer | null> {
    const { rows } = await this.#pool.query(
      "select * from customers where phone_e164=$1",
      [phoneE164],
    );
    return rows[0] ? toCustomer(rows[0]) : null;
  }
  async getCustomerByCode(displayCode: string): Promise<Customer | null> {
    const { rows } = await this.#pool.query(
      "select * from customers where display_code=$1",
      [displayCode],
    );
    return rows[0] ? toCustomer(rows[0]) : null;
  }
  async listCustomers(): Promise<Customer[]> {
    const { rows } = await this.#pool.query("select * from customers");
    return rows.map(toCustomer);
  }
  /**
   * Get-or-create, with the UNIQUE index as the arbiter. `on conflict (phone_e164) do nothing`
   * returns zero rows when someone else won the race, so the follow-up select resolves the
   * winner — no read-then-write window, no unique-violation error surfacing to the caller.
   * `created` is true only for the insert that actually landed.
   */
  async getOrCreateCustomerByPhone(
    candidate: Customer,
  ): Promise<{ customer: Customer; created: boolean }> {
    const inserted = await this.#pool.query(
      `insert into customers(id, display_code, name, phone_e164, email, created_at, notes, active)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (phone_e164) do nothing
       returning *`,
      [
        candidate.id,
        candidate.displayCode,
        candidate.name,
        candidate.phoneE164,
        candidate.email ?? null,
        candidate.createdAt,
        candidate.notes ?? null,
        candidate.active,
      ],
    );
    if (inserted.rows[0]) return { customer: toCustomer(inserted.rows[0]), created: true };

    const { rows } = await this.#pool.query(
      "select * from customers where phone_e164=$1",
      [candidate.phoneE164],
    );
    // Unreachable in practice: the arbiter is phone_e164, so a display_code collision throws
    // synchronously from the INSERT above, not here. This fires only if the row that caused the
    // conflict vanished between insert and select — impossible today (nothing deletes
    // customers). Surface it rather than returning a lie; the caller's retry mints a new code.
    if (!rows[0]) {
      throw new Error(
        `getOrCreateCustomerByPhone: insert conflicted but no customer holds ${candidate.phoneE164} ` +
          `(display_code collision on ${candidate.displayCode}? retry with a fresh code)`,
      );
    }
    return { customer: toCustomer(rows[0]), created: false };
  }
  async listReservationsForCustomer(id: CustomerId): Promise<Reservation[]> {
    const { rows } = await this.#pool.query(
      "select * from reservations where customer_id=$1",
      [id],
    );
    return rows.map(toReservation);
  }

  // ── Booking codes (#741, DEC-154) ─────────────────────────────────────────
  /**
   * Plain insert, NO `on conflict` — a duplicate code must throw so `ensureBookingCode` retries
   * with a fresh mint. An upsert here would hand one customer's live link to another booking,
   * which is the worst outcome this table can produce.
   */
  async saveBookingCode(row: BookingCode): Promise<void> {
    await this.#pool.query(
      `insert into booking_codes(code, reservation_id, created_at, expires_at, revoked_at)
       values ($1,$2,$3,$4,$5)`,
      [row.code, row.reservationId, row.createdAt, row.expiresAt ?? null, row.revokedAt ?? null],
    );
  }
  async getBookingCode(code: string): Promise<BookingCode | null> {
    const { rows } = await this.#pool.query("select * from booking_codes where code=$1", [code]);
    return rows[0] ? toBookingCode(rows[0]) : null;
  }
  async listBookingCodesForReservation(id: ReservationId): Promise<BookingCode[]> {
    const { rows } = await this.#pool.query(
      "select * from booking_codes where reservation_id=$1 order by created_at desc",
      [id],
    );
    return rows.map(toBookingCode);
  }
  /** `where revoked_at is null` keeps the FIRST revocation's timestamp — when the link actually
   *  died is the fact a "why won't my link open" conversation turns on. */
  async revokeBookingCode(code: string, atIso: string): Promise<void> {
    await this.#pool.query(
      "update booking_codes set revoked_at=$2 where code=$1 and revoked_at is null",
      [code, atIso],
    );
  }

  // ── Vessels ────────────────────────────────────────────────────────────────
  async saveVessel(v: Vessel): Promise<void> {
    await this.#pool.query(
      `insert into vessels(id, name, coi_max_pax, hue, home_location_id, notes, manning)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (id) do update set name=excluded.name, coi_max_pax=excluded.coi_max_pax,
         hue=excluded.hue,
         home_location_id=excluded.home_location_id, notes=excluded.notes, manning=excluded.manning`,
      [
        v.id,
        v.name,
        v.coiMaxPax,
        v.hue ?? null,
        v.homeLocationId ?? null,
        v.notes ?? null,
        JSON.stringify(v.manning),
      ],
    );
  }
  async getVessel(id: VesselId): Promise<Vessel | null> {
    const { rows } = await this.#pool.query(
      "select * from vessels where id=$1",
      [id],
    );
    return rows[0] ? toVessel(rows[0]) : null;
  }
  async listVessels(): Promise<Vessel[]> {
    const { rows } = await this.#pool.query("select * from vessels");
    return rows.map(toVessel);
  }

  // ── Crew ───────────────────────────────────────────────────────────────────
  async saveCrewMember(c: CrewMember): Promise<void> {
    await this.#pool.query(
      `insert into crew_members
         (id, name, phone, email, ratings, status, manual_boost, manual_floor, protocol_override, reliability_score, weekdays_off, gusto)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (id) do update set
         name=excluded.name, phone=excluded.phone, email=excluded.email, ratings=excluded.ratings,
         status=excluded.status, manual_boost=excluded.manual_boost, manual_floor=excluded.manual_floor,
         protocol_override=excluded.protocol_override, reliability_score=excluded.reliability_score,
         weekdays_off=excluded.weekdays_off, gusto=excluded.gusto`,
      [
        c.id,
        c.name,
        c.phone,
        c.email ?? null,
        JSON.stringify(c.ratings),
        c.status,
        c.manualBoost ?? null,
        c.manualFloor ?? null,
        c.protocolOverride ?? null,
        c.reliabilityScore,
        JSON.stringify(c.weekdaysOff ?? []),
        c.gusto ? JSON.stringify(c.gusto) : null,
      ],
    );
  }
  async getCrewMember(id: CrewMemberId): Promise<CrewMember | null> {
    const { rows } = await this.#pool.query(
      "select * from crew_members where id=$1",
      [id],
    );
    return rows[0] ? toCrew(rows[0]) : null;
  }
  async updateCrewContact(
    id: CrewMemberId,
    fields: { name?: string; phone?: string; email?: string | null },
  ): Promise<CrewMember | null> {
    // Only SET the columns actually passed — a single UPDATE that leaves
    // reliability_score/status/ratings/etc. untouched (DEC-094 lost-update fix).
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (fields.name !== undefined) sets.push(`name=$${vals.push(fields.name)}`);
    if (fields.phone !== undefined) sets.push(`phone=$${vals.push(fields.phone)}`);
    if (fields.email !== undefined) sets.push(`email=$${vals.push(fields.email)}`); // null clears
    if (sets.length === 0) return this.getCrewMember(id);
    const { rows } = await this.#pool.query(
      `update crew_members set ${sets.join(", ")} where id=$${vals.push(id)} returning *`,
      vals,
    );
    return rows[0] ? toCrew(rows[0]) : null;
  }
  async setCrewStatus(id: CrewMemberId, status: CrewStatus): Promise<CrewMember | null> {
    const { rows } = await this.#pool.query(
      "update crew_members set status=$1 where id=$2 returning *",
      [status, id],
    );
    return rows[0] ? toCrew(rows[0]) : null;
  }
  async updateCrewWeekdaysOff(
    id: CrewMemberId,
    weekdaysOff: number[],
  ): Promise<CrewMember | null> {
    // Targeted UPDATE (DEC-094) — touches only weekdays_off, so a concurrent engine
    // write to reliability/status/ratings isn't clobbered.
    const { rows } = await this.#pool.query(
      "update crew_members set weekdays_off=$1 where id=$2 returning *",
      [JSON.stringify(weekdaysOff), id],
    );
    return rows[0] ? toCrew(rows[0]) : null;
  }
  async updateCrewGusto(
    id: CrewMemberId,
    gusto: GustoIdentity,
  ): Promise<CrewMember | null> {
    // Targeted UPDATE (DEC-094) — touches only gusto (DEC-124, 12.3b).
    const { rows } = await this.#pool.query(
      "update crew_members set gusto=$1 where id=$2 returning *",
      [JSON.stringify(gusto), id],
    );
    return rows[0] ? toCrew(rows[0]) : null;
  }
  async addCrewMemberWithCredential(m: CrewMember, cred: Credential): Promise<void> {
    // One unit — a new hire is useless without their gating credential, so a
    // mid-write failure must leave NEITHER (mirrors saveImportRun).
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      await client.query(
        `insert into crew_members
           (id, name, phone, email, ratings, status, manual_boost, manual_floor, protocol_override, reliability_score, weekdays_off)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          m.id,
          m.name,
          m.phone,
          m.email ?? null,
          JSON.stringify(m.ratings),
          m.status,
          m.manualBoost ?? null,
          m.manualFloor ?? null,
          m.protocolOverride ?? null,
          m.reliabilityScore,
          JSON.stringify(m.weekdaysOff ?? []),
        ],
      );
      await client.query(
        `insert into credentials(id, crew_member_id, type, identifier, expiry) values ($1,$2,$3,$4,$5)`,
        [cred.id, cred.crewMemberId, cred.type, cred.identifier ?? null, cred.expiry],
      );
      await client.query("commit");
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }
  async listCrewMembers(): Promise<CrewMember[]> {
    const { rows } = await this.#pool.query("select * from crew_members");
    return rows.map(toCrew);
  }

  // ── Credentials ────────────────────────────────────────────────────────────
  async saveCredential(c: Credential): Promise<void> {
    await this.#pool.query(
      `insert into credentials(id, crew_member_id, type, identifier, expiry) values ($1,$2,$3,$4,$5)
       on conflict (id) do update set crew_member_id=excluded.crew_member_id, type=excluded.type,
         identifier=excluded.identifier, expiry=excluded.expiry`,
      [c.id, c.crewMemberId, c.type, c.identifier ?? null, c.expiry],
    );
  }
  async getCredential(id: CredentialId): Promise<Credential | null> {
    const { rows } = await this.#pool.query(
      "select * from credentials where id=$1",
      [id],
    );
    return rows[0] ? toCredential(rows[0]) : null;
  }
  async listCredentialsForCrew(
    crewMemberId: CrewMemberId,
  ): Promise<Credential[]> {
    const { rows } = await this.#pool.query(
      "select * from credentials where crew_member_id=$1",
      [crewMemberId],
    );
    return rows.map(toCredential);
  }
  async listAllCredentials(): Promise<Credential[]> {
    const { rows } = await this.#pool.query("select * from credentials");
    return rows.map(toCredential);
  }
  async removeCredential(id: CredentialId): Promise<void> {
    await this.#pool.query("delete from credentials where id=$1", [id]);
  }

  // ── PTO windows ────────────────────────────────────────────────────────────
  async savePtoWindow(w: PtoWindow): Promise<void> {
    await this.#pool.query(
      `insert into pto_windows(id, crew_member_id, start_date, end_date) values ($1,$2,$3,$4)
       on conflict (id) do update set crew_member_id=excluded.crew_member_id,
         start_date=excluded.start_date, end_date=excluded.end_date`,
      [w.id, w.crewMemberId, w.start, w.end],
    );
  }
  async listPtoWindowsForCrew(crewMemberId: CrewMemberId): Promise<PtoWindow[]> {
    const { rows } = await this.#pool.query(
      "select * from pto_windows where crew_member_id=$1",
      [crewMemberId],
    );
    return rows.map(toPto);
  }
  async listAllPtoWindows(): Promise<PtoWindow[]> {
    const { rows } = await this.#pool.query("select * from pto_windows");
    return rows.map(toPto);
  }
  async removePtoWindow(id: PtoWindowId): Promise<void> {
    await this.#pool.query("delete from pto_windows where id=$1", [id]);
  }

  // ── Time punches (SPEC §2.9) ───────────────────────────────────────────────
  async saveTimePunch(p: TimePunch): Promise<void> {
    // A 23505 here is the one-open-punch partial unique index refusing a second
    // open row (§2.9.4). It propagates: `clockIn` maps it to `already_in` — the
    // adapter's job is to let the constraint speak, not to swallow it.
    await this.#pool.query(
      `insert into time_punches(id, crew_member_id, in_at, out_at, shift_id, origin, admin_edited_at)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (id) do update set crew_member_id=excluded.crew_member_id,
         in_at=excluded.in_at, out_at=excluded.out_at, shift_id=excluded.shift_id,
         origin=excluded.origin, admin_edited_at=excluded.admin_edited_at`,
      [
        p.id,
        p.crewMemberId,
        p.inAt,
        p.outAt,
        p.shiftId,
        p.origin,
        p.adminEditedAt,
      ],
    );
  }
  async getTimePunch(id: TimePunchId): Promise<TimePunch | null> {
    const { rows } = await this.#pool.query(
      "select * from time_punches where id=$1",
      [id],
    );
    return rows[0] ? toTimePunch(rows[0]) : null;
  }
  async getOpenPunchForCrew(crewMemberId: CrewMemberId): Promise<TimePunch | null> {
    const { rows } = await this.#pool.query(
      "select * from time_punches where crew_member_id=$1 and out_at is null",
      [crewMemberId],
    );
    return rows[0] ? toTimePunch(rows[0]) : null;
  }
  async listTimePunchesForCrew(crewMemberId: CrewMemberId): Promise<TimePunch[]> {
    const { rows } = await this.#pool.query(
      "select * from time_punches where crew_member_id=$1 order by in_at desc",
      [crewMemberId],
    );
    return rows.map(toTimePunch);
  }
  async listTimePunchesBetween(
    fromInstant: string,
    toInstant: string,
  ): Promise<TimePunch[]> {
    // Half-open [from, to) — see the port doc. `text` comparison is exact for
    // same-shape ISO-8601 UTC strings, which is what `.toISOString()` emits.
    const { rows } = await this.#pool.query(
      "select * from time_punches where in_at >= $1 and in_at < $2 order by in_at asc",
      [fromInstant, toInstant],
    );
    return rows.map(toTimePunch);
  }
  async listAllTimePunches(): Promise<TimePunch[]> {
    const { rows } = await this.#pool.query("select * from time_punches");
    return rows.map(toTimePunch);
  }
  async removeTimePunch(id: TimePunchId): Promise<void> {
    await this.#pool.query("delete from time_punches where id=$1", [id]);
  }

  // ── Time-punch edit trail (#635) ───────────────────────────────────────────
  async appendTimePunchEdit(e: TimePunchEdit): Promise<void> {
    // Append-only: `do nothing` on conflict rather than an upsert, so a retried write
    // can't rewrite history. There is no update path and no delete path by design.
    await this.#pool.query(
      `insert into time_punch_edits(id, time_punch_id, actor_kind, actor_id, at, action,
         from_in_at, from_out_at, to_in_at, to_out_at, reason)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (id) do nothing`,
      [e.id, e.timePunchId, e.actorKind, e.actorId, e.at, e.action,
       e.fromInAt, e.fromOutAt, e.toInAt, e.toOutAt, e.reason],
    );
  }
  async listTimePunchEdits(timePunchId: TimePunchId): Promise<TimePunchEdit[]> {
    const { rows } = await this.#pool.query(
      "select * from time_punch_edits where time_punch_id=$1 order by at asc",
      [timePunchId],
    );
    return rows.map(toTimePunchEdit);
  }

  // ── Events ─────────────────────────────────────────────────────────────────
  async saveEvent(e: Event): Promise<void> {
    await this.#pool.query(
      `insert into events(id, vessel_id, date, time, capacity, status, dock, source, price, duration_minutes, hold_minutes) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (id) do update set vessel_id=excluded.vessel_id, date=excluded.date,
         time=excluded.time, capacity=excluded.capacity, status=excluded.status, dock=excluded.dock,
         source=excluded.source, price=excluded.price, duration_minutes=excluded.duration_minutes,
         hold_minutes=excluded.hold_minutes`,
      [e.id, e.vesselId, e.date, e.time, e.capacity, e.status, e.dock ?? null, e.source, e.price ?? null, e.durationMinutes ?? null, e.holdMinutes ?? null],
    );
  }
  async getEvent(id: EventId): Promise<Event | null> {
    const { rows } = await this.#pool.query("select * from events where id=$1", [
      id,
    ]);
    return rows[0] ? toEvent(rows[0]) : null;
  }
  async listEvents(): Promise<Event[]> {
    const { rows } = await this.#pool.query("select * from events");
    return rows.map(toEvent);
  }
  async listEventsForVesselDays(days: readonly VesselDay[]): Promise<Event[]> {
    // Empty scope ⇒ empty result, and it returns BEFORE the query (#999). `in ()` is a syntax
    // error in Postgres, but the reason to guard is the other one: a caller with nothing to form
    // must form nothing, and the shape that degrades to "select everything" is the bug this whole
    // change removes.
    if (days.length === 0) return [];
    // Two parallel arrays unnested into a join, rather than N `or` pairs: one plan whatever the
    // scope size, and no statement-text churn for the query cache. Both statuses — an
    // all-cancelled vessel-day must still be visited so its shift derives to `Cancelled`.
    const { rows } = await this.#pool.query(
      `select e.* from events e
         join unnest($1::text[], $2::text[]) as d(vessel_id, date)
           on e.vessel_id = d.vessel_id and e.date = d.date`,
      [days.map((d) => String(d.vesselId)), days.map((d) => d.date)],
    );
    return rows.map(toEvent);
  }
  async listActiveVesselDays(fromDate: string, toDate: string): Promise<VesselDay[]> {
    // The union is the design, not an optimisation. The events half looks forward inside the
    // window; the shifts half has NO lower date bound, so a vessel-day that went bad and then
    // aged past the window is still repaired rather than stranded — which is the moment the
    // breakage would otherwise become permanent and stop being reported. Excluding terminal rows
    // is what drains it: every visit either re-derives a live day or makes the row terminal.
    //
    // The terminal set is PASSED, not spelled in the SQL. `TERMINAL_SHIFT_STATES` is the one
    // definition (`domain/states.ts`), and a hand-written `not in ('Completed','Cancelled')` here
    // is a second spelling that a new terminal state would silently leave behind — the exact
    // defect class `flags.ts` documents from #588 ("two spellings of one guard, and only one of
    // them ever gets fixed"). The in-memory adapter reads the same constant.
    const { rows } = await this.#pool.query(
      `select vessel_id, date from events where date between $1 and $2
       union
       select vessel_id, date from shifts where state <> all($3::text[])`,
      [fromDate, toDate, [...TERMINAL_SHIFT_STATES]],
    );
    return rows.map((r: { vessel_id: string; date: string }) => ({
      vesselId: asId<"VesselId">(r.vessel_id),
      date: r.date,
    }));
  }

  // ── Reservation catalog (DEC-123/125) — read-only in 12.0 ───────────────────
  async listOfferings(): Promise<Offering[]> {
    const { rows } = await this.#pool.query("select * from offerings");
    return rows.map(toOffering);
  }
  async getOffering(id: OfferingId): Promise<Offering | null> {
    const { rows } = await this.#pool.query(
      "select * from offerings where id = $1",
      [id],
    );
    return rows[0] ? toOffering(rows[0]) : null;
  }
  async saveOffering(o: Offering): Promise<void> {
    await this.#pool.query(
      `insert into offerings
         (id, tenant_id, name, status, vessel_ids, location_id, schedule, base_price_cents, price_variations, included_guest_count, extra_guest_price_cents, description, trip_length_minutes, hold_minutes, arrive_before_minutes, gratuity_kinds, add_on_ids)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       on conflict (id) do update set
         tenant_id=excluded.tenant_id, name=excluded.name, status=excluded.status,
         vessel_ids=excluded.vessel_ids, location_id=excluded.location_id,
         schedule=excluded.schedule, base_price_cents=excluded.base_price_cents,
         price_variations=excluded.price_variations, included_guest_count=excluded.included_guest_count,
         extra_guest_price_cents=excluded.extra_guest_price_cents,
         description=excluded.description, trip_length_minutes=excluded.trip_length_minutes,
         hold_minutes=excluded.hold_minutes, arrive_before_minutes=excluded.arrive_before_minutes,
         gratuity_kinds=excluded.gratuity_kinds, add_on_ids=excluded.add_on_ids`,
      [
        o.id,
        o.tenantId,
        o.name,
        o.status,
        JSON.stringify(o.vesselIds),
        o.locationId,
        JSON.stringify(o.schedule),
        o.basePriceCents,
        JSON.stringify(o.priceVariations),
        o.includedGuestCount ?? null,
        o.extraGuestPriceCents,
        o.description ?? null,
        o.tripLengthMinutes ?? null,
        o.holdMinutes ?? null,
        o.arriveBeforeMinutes ?? null,
        o.gratuityKinds ? JSON.stringify(o.gratuityKinds) : null,
        o.addOnIds ? JSON.stringify(o.addOnIds) : null,
      ],
    );
  }
  async listLocations(): Promise<Location[]> {
    const { rows } = await this.#pool.query("select * from locations");
    return rows.map(toLocation);
  }
  async getLocation(id: LocationId): Promise<Location | null> {
    const { rows } = await this.#pool.query(
      "select * from locations where id = $1",
      [id],
    );
    return rows[0] ? toLocation(rows[0]) : null;
  }
  async saveLocation(l: Location): Promise<void> {
    await this.#pool.query(
      `insert into locations (id, name, pickup_description, pickup_link, route_description)
       values ($1,$2,$3,$4,$5)
       on conflict (id) do update set
         name=excluded.name, pickup_description=excluded.pickup_description,
         pickup_link=excluded.pickup_link, route_description=excluded.route_description`,
      [l.id, l.name, l.pickupDescription, l.pickupLink ?? null, l.routeDescription],
    );
  }
  async listBlocks(): Promise<Block[]> {
    const { rows } = await this.#pool.query("select * from blocks");
    return rows.map(toBlock);
  }
  async saveBlock(b: Block): Promise<void> {
    // Flat columns per kind; the unused ones stay null (house style over three narrow tables).
    const row = {
      locationId: b.kind === "location" ? b.locationId : null,
      vesselId: b.kind === "vessel" || b.kind === "vesselHold" ? b.vesselId : null,
      date: b.kind === "location" || b.kind === "vesselHold" ? b.date : null,
      startTime: b.kind === "location" ? b.startTime : null,
      endTime: b.kind === "location" ? b.endTime : null,
      startDate: b.kind === "vessel" ? b.startDate : null,
      endDate: b.kind === "vessel" ? b.endDate : null,
      time: b.kind === "vesselHold" ? b.time : null,
    };
    await this.#pool.query(
      `insert into blocks
         (id, kind, location_id, vessel_id, date, start_time, end_time, start_date, end_date, time, note)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (id) do update set
         kind=excluded.kind, location_id=excluded.location_id, vessel_id=excluded.vessel_id,
         date=excluded.date, start_time=excluded.start_time, end_time=excluded.end_time,
         start_date=excluded.start_date, end_date=excluded.end_date, time=excluded.time, note=excluded.note`,
      [
        b.id,
        b.kind,
        row.locationId,
        row.vesselId,
        row.date,
        row.startTime,
        row.endTime,
        row.startDate,
        row.endDate,
        row.time,
        b.note ?? null,
      ],
    );
  }
  async removeBlock(id: BlockId): Promise<void> {
    await this.#pool.query("delete from blocks where id=$1", [id]);
  }

  // ── Payments (DEC-107) ──────────────────────────────────────────────────────
  async getPaymentConfig(): Promise<PaymentConfig> {
    const { rows } = await this.#pool.query(
      "select key, value from app_settings where key like 'payment.%'",
    );
    const kv = new Map<string, string>(rows.map((r) => [r.key, r.value]));
    const num = (k: string, d: number): number => {
      const n = kv.has(k) ? Number(kv.get(k)) : NaN;
      return Number.isFinite(n) ? n : d; // absent / unparseable ⇒ default (DEC-054)
    };
    return {
      // The deposit alone is read whole-or-default and logged when malformed (issue #1250); the
      // other keys keep their lenient `num()` parse.
      depositCents: parseDepositCents(kv.get(DEPOSIT_CENTS_KEY)),
      taxRateBps: num("payment.tax_rate_bps", PAYMENT_CONFIG_DEFAULTS.taxRateBps),
      serviceFeeBps: num("payment.service_fee_bps", PAYMENT_CONFIG_DEFAULTS.serviceFeeBps),
      balanceDueDaysBeforeEvent: num(
        "payment.balance_due_days",
        PAYMENT_CONFIG_DEFAULTS.balanceDueDaysBeforeEvent,
      ),
      balanceReleaseDaysBeforeEvent: num(
        "payment.balance_release_days",
        PAYMENT_CONFIG_DEFAULTS.balanceReleaseDaysBeforeEvent,
      ),
      // Stored as the raw comma list and parsed on read, like the deposit: a list that does not
      // parse reads as the default and is logged (issue #1254).
      balanceRetryDaysAfterDue: parseBalanceRetryDays(kv.get(BALANCE_RETRY_DAYS_KEY)),
    };
  }
  async setPaymentConfig(patch: Partial<PaymentConfig>, at: string): Promise<void> {
    const entries: [string, string][] = [];
    if (patch.depositCents !== undefined) entries.push([DEPOSIT_CENTS_KEY, String(patch.depositCents)]);
    if (patch.taxRateBps !== undefined) entries.push(["payment.tax_rate_bps", String(patch.taxRateBps)]);
    if (patch.serviceFeeBps !== undefined) entries.push(["payment.service_fee_bps", String(patch.serviceFeeBps)]);
    if (patch.balanceDueDaysBeforeEvent !== undefined) entries.push(["payment.balance_due_days", String(patch.balanceDueDaysBeforeEvent)]);
    if (patch.balanceReleaseDaysBeforeEvent !== undefined) entries.push(["payment.balance_release_days", String(patch.balanceReleaseDaysBeforeEvent)]);
    if (patch.balanceRetryDaysAfterDue !== undefined) entries.push([BALANCE_RETRY_DAYS_KEY, patch.balanceRetryDaysAfterDue.join(",")]);
    for (const [key, value] of entries) {
      await this.#pool.query(
        `insert into app_settings(key, value, updated_at) values ($1,$2,$3)
         on conflict (key) do update set value=excluded.value, updated_at=excluded.updated_at`,
        [key, value, at],
      );
    }
  }
  async getBookingCutoffHours(): Promise<number> {
    const { rows } = await this.#pool.query("select value from app_settings where key=$1", [BOOKING_CUTOFF_KEY]);
    return parseBookingCutoffHours(rows[0]?.value);
  }
  async setBookingCutoffHours(hours: number, at: string): Promise<void> {
    await this.#pool.query(
      `insert into app_settings(key, value, updated_at) values ($1,$2,$3)
       on conflict (key) do update set value=excluded.value, updated_at=excluded.updated_at`,
      [BOOKING_CUTOFF_KEY, String(hours), at],
    );
  }
  async getContactPhone(): Promise<CanonicalPhone | null> {
    const { rows } = await this.#pool.query("select value from app_settings where key=$1", [CONTACT_PHONE_KEY]);
    return parseContactPhone(rows[0]?.value);
  }
  async setContactPhone(raw: string, at: string): Promise<void> {
    await this.#pool.query(
      `insert into app_settings(key, value, updated_at) values ($1,$2,$3)
       on conflict (key) do update set value=excluded.value, updated_at=excluded.updated_at`,
      [CONTACT_PHONE_KEY, raw, at],
    );
  }
  async savePayment(p: Payment): Promise<void> {
    await this.#pool.query(
      // Insert-only: a payment row is immutable once written. A re-delivered webhook must
      // NOT rewrite created_at (or, once refund reconciliation lands, reset status) — so
      // do nothing on a duplicate id rather than overwrite. Idempotent by construction.
      `insert into payments(id, reservation_id, method, kind, amount_cents, tax_cents, gratuity_cents, service_fee_cents, currency,
         stripe_checkout_session_id, stripe_payment_intent_id, status, refunded_cents, created_at, receipt_url, flex_cents)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       on conflict (id) do nothing`,
      [
        p.id,
        p.reservationId,
        p.method,
        p.kind,
        p.amountCents,
        p.taxCents,
        p.gratuityCents ?? null,
        p.serviceFeeCents ?? null,
        p.currency,
        p.stripeCheckoutSessionId ?? null,
        p.stripePaymentIntentId ?? null,
        p.status,
        p.refundedCents ?? null,
        p.createdAt,
        p.receiptUrl ?? null,
        p.flexCents ?? null,
      ],
    );
  }
  async getPayment(id: PaymentId): Promise<Payment | null> {
    const { rows } = await this.#pool.query("select * from payments where id=$1", [id]);
    return rows[0] ? toPayment(rows[0]) : null;
  }
  async listAllPayments(): Promise<Payment[]> {
    const { rows } = await this.#pool.query("select * from payments");
    return rows.map(toPayment);
  }
  async getPaymentByIntentId(stripePaymentIntentId: string): Promise<Payment | null> {
    // `order by` is NOT decoration. The index is deliberately non-unique (a unique one would
    // turn a historical duplicate into a failed migration on a production table), so two rows
    // sharing an intent is possible — and an unordered `limit 1` would then reconcile a refund
    // against whichever row Postgres happened to return, varying between executions, leaving
    // the other reading paid. Oldest-first is at least deterministic and repeatable; a genuine
    // duplicate is a reconciliation problem for a human, but it must not be a coin flip.
    const { rows } = await this.#pool.query(
      "select * from payments where stripe_payment_intent_id=$1 order by created_at, id limit 1",
      [stripePaymentIntentId],
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }
  async markPaymentRefunded(id: PaymentId, refundedTotalCents: number): Promise<void> {
    // The status is derived IN SQL from the row's own amount_cents rather than passed in,
    // so a caller can't record a full refund as partial (or vice versa) by reading a stale
    // amount. `greatest` makes redelivery idempotent: re-recording the same refund can only
    // hold the total steady, never rewind it, and a second partial refund accumulates.
    await this.#pool.query(
      `update payments
          set refunded_cents = greatest(coalesce(refunded_cents, 0), $2),
              status = case when greatest(coalesce(refunded_cents, 0), $2) >= amount_cents
                            then 'refunded' else 'partially_refunded' end
        where id = $1`,
      [id, refundedTotalCents],
    );
  }
  async markPaymentDisputed(
    id: PaymentId,
    status: "disputed" | "dispute_lost" | "succeeded",
  ): Promise<void> {
    // The `not in` is the guard, not a race check: a refunded row keeps its refund status
    // because that status carries an amount (`refunded_cents`) a dispute state would erase,
    // and both already answer false to `countsAsPaid`. See the port doc for the full reason.
    //
    // No `greatest`-style monotonicity here, unlike the refund write, and deliberately: a
    // dispute legitimately moves BACKWARDS (disputed → succeeded when we win), so the last
    // event's computed state is the truth. Redelivery is still a no-op — the same event
    // computes the same status.
    // `dispute_lost` is TERMINAL and cannot be walked back (@code-review, issue #723). Stripe
    // does not guarantee delivery order, so a stale `charge.dispute.updated` can arrive AFTER
    // the `closed` that resolved it — and since the dispute is closed, no further event will
    // ever come to correct the row. Refusing to move off a terminal state kills that case.
    //
    // The `won` case is NOT fully closed by this and the limitation is deliberate: a win writes
    // `succeeded`, which is indistinguishable from never-disputed, so a stale `under_review`
    // landing after it flips the row back to `disputed`. Detecting that needs the dispute's own
    // id and timestamp on the row — a migration, and its own decision. The alert still fires,
    // so the failure is loud and hand-correctable rather than silent.
    await this.#pool.query(
      `update payments
          set status = $2
        where id = $1
          and status not in ('refunded', 'partially_refunded', 'dispute_lost')`,
      [id, status],
    );
  }
  async listPaymentsForReservation(reservationId: ReservationId): Promise<Payment[]> {
    const { rows } = await this.#pool.query(
      "select * from payments where reservation_id=$1 order by created_at",
      [reservationId],
    );
    return rows.map(toPayment);
  }

  // ── Reservations ───────────────────────────────────────────────────────────
  async saveReservation(r: Reservation): Promise<void> {
    const cols = RESERVATION_COLUMNS;
    const set = cols.slice(1).map((c) => `${c}=excluded.${c}`).join(", ");
    await this.#pool.query(
      `insert into reservations(${cols.join(", ")})
       values (${placeholders(cols.length)})
       on conflict (id) do update set ${set}`,
      reservationValues(r),
    );
  }
  async getReservation(id: ReservationId): Promise<Reservation | null> {
    const { rows } = await this.#pool.query(
      "select * from reservations where id=$1",
      [id],
    );
    return rows[0] ? toReservation(rows[0]) : null;
  }
  async listReservationsForEvent(eventId: EventId): Promise<Reservation[]> {
    const { rows } = await this.#pool.query(
      "select * from reservations where event_id=$1",
      [eventId],
    );
    return rows.map(toReservation);
  }
  async listAllReservations(): Promise<Reservation[]> {
    const { rows } = await this.#pool.query("select * from reservations");
    return rows.map(toReservation);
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
    // Confirm the pending row (DEC-109/125, §2.8.6). One transaction: (0) lock the row and
    // check its state; (1) hull free of every OTHER trip and OTHER live pending row; (2)
    // materialize the Muster Event at its slot identity — `on conflict do nothing` + the
    // partial-unique `events_muster_slot_identity` guardrail make concurrent confirms collide,
    // so at most one row per physical boat-slot, resurrecting a cancelled one in place (#616);
    // (3) FLIP the row to `booked` under the whole-boat mutex — the same guarantee the retired
    // `writeSlotBooking` insert gave, now an update of the row checkout already wrote. The row's
    // event_id is reconciled to the row that actually backs the slot (a pre-existing override
    // wins).
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      // (0) SERIALIZE THE HULL-DAY. The overlap check below reads rows that a concurrent
      // booking at a DIFFERENT time has not inserted yet — a phantom, which no row lock can
      // prevent (`for update` locks rows that exist). Two buyers of 13:30 and 14:00 on one
      // boat would each look, see nothing, and both write. An advisory lock keyed on the
      // hull-day is the narrowest thing that actually serializes them; it releases with the
      // transaction, and it touches no other boat and no other date.
      await client.query("select pg_advisory_xact_lock(hashtext($1))", [
        `${String(event.vesselId)}|${event.date}`,
      ]);
      // (0b) Lock the row and read its state. A `booked` row is a redelivery — `already`, with
      // the booked row. A missing or non-`pending` row is `lost` and writes nothing (a payment
      // must never resurrect a cancelled reservation).
      const rowRes = await client.query("select * from reservations where id=$1 for update", [
        reservationId,
      ]);
      if (rowRes.rowCount === 0) {
        await client.query("rollback");
        return { result: "lost" };
      }
      const row = toReservation(rowRes.rows[0]);
      if (row.status === "booked") {
        await client.query("commit");
        return { result: "already", reservation: row };
      }
      if (row.status !== "pending") {
        await client.query("rollback");
        return { result: "lost" };
      }
      // (0b) The HULL must be free over this departure — any other scheduled trip, either
      // source, at an overlapping time (#615, #691). Exempts the MUSTER event at this exact
      // slot, which is the slot being claimed; a Xola event at the same clock time is a
      // foreign occupant and must still block. "HH:MM" text compared as minutes past
      // midnight; a trip is measured by its hold minutes, else its trip time, else a full trip,
      // never zero (`eventHoldMinutesSql`, the twin of `eventHoldMinutes` in hull-busy.ts).
      const overlap = await client.query(
        `select 1 from events
          where vessel_id = $1
            and date = $2
            and status = 'scheduled'
            and not (source = 'muster' and time = $3)
            and (split_part(time, ':', 1)::int * 60 + split_part(time, ':', 2)::int)
                  < $4::int + $5::int
            and (split_part(time, ':', 1)::int * 60 + split_part(time, ':', 2)::int
                  + ${eventHoldMinutesSql("$6")}) > $4::int
          limit 1`,
        // $5 is the NEW booking's length; $6 is the standing length an EXISTING untimed row is
        // measured at. They are different numbers and coalescing against $5 was a bug: a short
        // new charter would shrink an untimed 100-minute trip beside it and open a gap that is
        // not there. `busyIntervalsFor` always measures an existing untimed row at
        // XOLA_TRIP_MINUTES, and this predicate is the backstop for that same read. The new
        // booking is measured by its own hold minutes too (`eventHoldMinutes`, issue #1238).
        [
          event.vesselId,
          event.date,
          event.time,
          minutesOfDay(event.time),
          eventHoldMinutes(event),
          XOLA_TRIP_MINUTES,
        ],
      );
      if ((overlap.rowCount ?? 0) > 0) {
        await client.query("rollback");
        return { result: "lost" }; // another trip holds this boat over this departure
      }
      // (0c) …and free of every OTHER LIVE pending row on the hull, each measured by its OWN
      // hold minutes (§2.8.3). The row being flipped is itself a live pending row here, so it is
      // exempt by its id ($6); the customer's earlier same-session attempts by holder token ($7).
      const pendingOverlap = await client.query(
        pendingOverlapSql(),
        [
          event.vesselId,
          event.date,
          minutesOfDay(event.time),
          eventHoldMinutes(event),
          pendingLiveSince,
          String(reservationId),
          row.holderToken ?? null,
        ],
      );
      if ((pendingOverlap.rowCount ?? 0) > 0) {
        await client.query("rollback");
        return { result: "lost" }; // somebody is paying for this boat over this departure
      }
      await client.query(
        `insert into events (id, vessel_id, date, time, capacity, status, source, price, dock, duration_minutes, hold_minutes)
         values ($1,$2,$3,$4,$5,$6,'muster',$7,$8,$9,$10)
         on conflict do nothing`,
        [
          event.id,
          event.vesselId,
          event.date,
          event.time,
          event.capacity,
          event.status,
          event.price ?? null,
          event.dock ?? null,
          event.durationMinutes ?? null,
          event.holdMinutes ?? null,
        ],
      );
      // RESURRECT a cancelled slot (#616). `events_muster_slot_identity` is
      // `(vessel_id, date, time) where source='muster'` — it says nothing about status, so a
      // cancelled row still OWNS the identity: the insert above conflicts into a no-op and the
      // `status='scheduled'` select below finds nothing, returning `lost` forever. Cancelling a
      // booking would brick its boat-slot permanently, which is the opposite of what cancelling
      // is for.
      //
      // Re-materializing in place is the fix, and it must carry the NEW booking's frozen money:
      // `price` is resolved at this customer's checkout-start (DEC-125) and keeping the previous
      // customer's would derive their balance from a fare nobody quoted. `capacity` and
      // `duration_minutes` are re-frozen for the same reason (vessel COI / offering trip length
      // at THIS materialization, #570).
      //
      // `dock` is deliberately NOT touched: it is a property of where the boat leaves from, not
      // of the booking, and the candidate never carries one — writing `null` would erase an
      // operator's dock assignment on every resale.
      //
      // Scoped to `status='cancelled'`, never a scheduled row: this runs inside the hull-day
      // advisory lock, but a predicate that could also match a LIVE slot would let a losing
      // concurrent booking overwrite the winner's frozen price.
      await client.query(
        `update events
            set status = 'scheduled', capacity = $4, price = $5, duration_minutes = $6,
                hold_minutes = $7
          where vessel_id=$1 and date=$2 and time=$3
            and source='muster' and status='cancelled'`,
        [
          event.vesselId,
          event.date,
          event.time,
          event.capacity,
          event.price ?? null,
          event.durationMinutes ?? null,
          event.holdMinutes ?? null,
        ],
      );
      const slot = await client.query(
        `select id from events
         where vessel_id=$1 and date=$2 and time=$3 and source='muster' and status='scheduled'
         for update`,
        [event.vesselId, event.date, event.time],
      );
      if (slot.rowCount === 0) {
        await client.query("rollback");
        return { result: "lost" }; // slot un-materializable (e.g. cancelled) — no oversell
      }
      const eventId = asId<"EventId">(slot.rows[0].id);
      // (3) FLIP the pending row to `booked` under the whole-boat mutex — an UPDATE of the row
      // checkout wrote, not an insert. `event_id` reconciled to the row backing the slot; the
      // confirm patch (`updated_at`, `customer_id`, `extras_cents`) applied, each `coalesce`d so
      // an absent patch field leaves what checkout froze. Guarded by `status='pending'` and the
      // `not exists` mutex, so a redelivery that already flipped it, or a rival already booked on
      // the slot, updates zero rows → `lost` (the redelivery is caught earlier as `already`).
      // `source`: an operator's booking becomes an ordinary one the moment it is paid (16.1) —
      // `admin` only ever meant "awaiting payment, never lapses" (DEC-163). In this statement, not
      // a second one, so no reader sees a booked `admin` row the `muster`-scoped mutex cannot.
      const flipped = await client.query(
        `update reservations
            set status='booked',
                source=case when source='admin' then 'muster' else source end,
                event_id=$2,
                updated_at=coalesce($3, updated_at),
                customer_id=coalesce($4, customer_id),
                extras_cents=coalesce($5, extras_cents),
                stripe_payment_method_id=coalesce($6, stripe_payment_method_id)
          where id=$1 and status='pending'
            and not exists (
              select 1 from reservations
              where event_id=$2 and source='muster' and status='booked' and id <> $1
            )
        returning *`,
        [
          reservationId,
          eventId,
          patch.updatedAt ?? null,
          patch.customerId ?? null,
          patch.extrasCents ?? null,
          patch.stripePaymentMethodId ?? null,
        ],
      );
      if (flipped.rowCount === 0) {
        await client.query("rollback");
        return { result: "lost" };
      }
      await client.query("commit");
      return { result: "won", eventId, reservation: toReservation(flipped.rows[0]) };
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }

  async savePendingIfHullFree(
    reservation: Reservation,
    pendingLiveSince: string,
  ): Promise<{ result: "won" } | { result: "lost" }> {
    // The pending write (14.4, §2.8.3): check and insert under ONE hull-day lock — the same
    // `pg_advisory_xact_lock` as `saveBookingIfSlotFree`, so a pending write and a confirm on
    // the same boat-day serialize against each other too. The candidate is measured by ITS hold
    // minutes; every rival by its own. No self-exemption against events: a pending row has no
    // Event, so any scheduled trip at its slot is somebody else's. The same-token exemption is
    // the retry case: a customer's second attempt must not be refused by their first.
    if (reservation.status !== "pending") throw new Error("savePendingIfHullFree: status must be pending");
    const { vesselId, date, time, holdMinutes } = reservation;
    if (!vesselId || !date || !time || holdMinutes === undefined) {
      throw new Error("savePendingIfHullFree: a pending row names vesselId, date, time and holdMinutes");
    }
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtext($1))", [`${String(vesselId)}|${date}`]);
      const start = minutesOfDay(time);
      const events = await client.query(
        `select 1 from events
          where vessel_id = $1
            and date = $2
            and status = 'scheduled'
            and (split_part(time, ':', 1)::int * 60 + split_part(time, ':', 2)::int)
                  < $3::int + $4::int
            and (split_part(time, ':', 1)::int * 60 + split_part(time, ':', 2)::int
                  + ${eventHoldMinutesSql("$5")}) > $3::int
          limit 1`,
        [vesselId, date, start, holdMinutes, XOLA_TRIP_MINUTES],
      );
      if ((events.rowCount ?? 0) > 0) {
        await client.query("rollback");
        return { result: "lost" };
      }
      const pending = await client.query(
        pendingOverlapSql(),
        [vesselId, date, start, holdMinutes, pendingLiveSince, null, reservation.holderToken ?? null],
      );
      if ((pending.rowCount ?? 0) > 0) {
        await client.query("rollback");
        return { result: "lost" };
      }
      await client.query(
        `insert into reservations (${RESERVATION_COLUMNS.join(", ")})
         values (${placeholders(RESERVATION_COLUMNS.length)})`,
        reservationValues(reservation),
      );
      await client.query("commit");
      return { result: "won" };
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }

  async cancelPendingIfUnpaid(
    reservationId: ReservationId,
    by: CancelledBy,
    at: string,
  ): Promise<boolean> {
    // One guarded statement. The confirm flip holds `for update` on this row and requires
    // `status='pending'`; this update waits on that lock, re-evaluates its own `status='pending'`
    // after the flip commits, and matches nothing — so a paid booking is never cancelled here.
    const res = await this.#pool.query(
      `update reservations
          set status='cancelled', cancelled_by=$2, updated_at=$3
        where id=$1 and status='pending'`,
      [reservationId, by, at],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async cancelBookingAndRelease(
    reservationId: ReservationId,
    eventId: EventId,
    by: CancelledBy,
    at: string,
    owedRefund?: NewRefundRecord,
  ): Promise<{ cancelled: boolean; released: boolean; refused?: "refund_unfinished" }> {
    // The booking's cancel and its boat's release are ONE transaction (issue #1228), and so is the
    // refund record it owes (issue #1278): both land or
    // neither does. It takes the SAME hull-day advisory lock `bookPendingIfHullFree` takes, so a
    // cancel and a confirm of the slot it frees serialize instead of merely being atomic apiece —
    // without it, a buyer who wins the freed slot between the two writes has their live, paid
    // booking's Event cancelled under them.
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      // **Hull-day advisory lock first, rows second** — the order `bookPendingIfHullFree` uses.
      // Taking a row first and then wanting the advisory lock is how a cancel and a confirm
      // deadlock (a 40P01 the caller has no handling for). So this first read is deliberately
      // WITHOUT `for update`: it only learns which hull-day the lock is keyed on.
      const probe = await client.query("select vessel_id, date from events where id=$1", [eventId]);
      const hullDay = probe.rows[0];
      if (hullDay) {
        await client.query("select pg_advisory_xact_lock(hashtext($1))", [
          `${hullDay.vessel_id}|${hullDay.date}`,
        ]);
      }
      // NOW the Event row, and its status re-read under both locks. A missing Event has nothing to
      // lock or release: the booking still cancels below.
      const found = hullDay
        ? await client.query("select status, source from events where id=$1 for update", [eventId])
        : null;
      // One guarded statement: a second press waits on the first's lock, re-evaluates
      // `status='booked'` after it commits, and matches nothing.
      const cancelled = await client.query(
        `update reservations
            set status='cancelled', cancelled_by=$2, updated_at=$3
          where id=$1 and status='booked'`,
        [reservationId, by, at],
      );
      if ((cancelled.rowCount ?? 0) === 0) {
        await client.query("rollback");
        return { cancelled: false, released: false };
      }
      // The refund this cancel owes goes in the same write (issue #1278). A booking with an unfinished
      // record refuses it, and the cancel goes with it. An insert that fails for any other reason
      // throws, which rolls the cancel back: a cancel never commits with its refund lost.
      if (owedRefund) {
        const inFlight = await client.query(
          `select 1 from refund_records
            where reservation_id = $1 and state = 'unfinished' and reason <> 'sold_out' limit 1`,
          [reservationId],
        );
        if ((inFlight.rowCount ?? 0) > 0) {
          await client.query("rollback");
          return { cancelled: false, released: false, refused: "refund_unfinished" };
        }
        try {
          await client.query(
            `insert into refund_records
               (id, reservation_id, reason, actor_kind, actor_id, asked_cents, quoted_cents,
                expected_refunded_cents, created_at, claimed_at)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
            refundRecordValues(owedRefund),
          );
          await insertRefundLegs(client, owedRefund.id, owedRefund.legs ?? []);
        } catch (e) {
          // A rival press inserted its unfinished record between the read above and this insert: the
          // partial unique index says so. That is the refusal, not a failure.
          if ((e as { constraint?: string }).constraint === "refund_records_one_unfinished_per_booking") {
            await client.query("rollback");
            return { cancelled: false, released: false, refused: "refund_unfinished" };
          }
          throw e;
        }
      }
      // An Event that is gone, not Muster's or already cancelled releases nothing — and does NOT
      // roll the cancel back, or the caller would read a lost press and send no refund.
      const event = found?.rows[0];
      let released = false;
      if (event && event.source === "muster" && event.status === "scheduled") {
        const claimed = await client.query(
          `select 1 from reservations
            where event_id=$1 and source='muster' and status='booked' limit 1`,
          [eventId],
        );
        // Somebody else is on this boat — never release it.
        if ((claimed.rowCount ?? 0) === 0) {
          const updated = await client.query(
            "update events set status='cancelled' where id=$1 and status='scheduled'",
            [eventId],
          );
          released = (updated.rowCount ?? 0) > 0;
        }
      }
      await client.query("commit");
      return { cancelled: true, released };
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }

  async getReservationByPaymentIntentId(paymentIntentId: string): Promise<Reservation | null> {
    // Matches ANY id the row minted (§2.8.5, 14.6). `@> array[$1]` is the GIN-indexed containment
    // form. A given intent is minted for exactly one checkout, so at most one row matches.
    const { rows } = await this.#pool.query(
      `select * from reservations where payment_intent_ids @> array[$1::text] limit 1`,
      [paymentIntentId],
    );
    return rows[0] ? toReservation(rows[0]) : null;
  }

  async recordCheckoutAttempt(attempt: Reservation, paymentIntentId: string | null): Promise<void> {
    // Append the id when there IS one (additive — a superseded id stays findable, §2.8.5); re-freeze
    // the customer's answers ONLY while `pending`. Never writes `status`/`event_id`, so a retry
    // whose read preceded a concurrent confirm cannot revert the just-booked row to pending.
    //
    // Every `case when status = 'pending'` below is that same guard, spelled out per column rather
    // than hoisted into a `where` clause — because the append above must run on a booked row and
    // none of these may.
    //
    // `checkout_attempts` is incremented unguarded for the same reason the append is (15.9): a
    // submit that landed after a rival took the hull is still an attempt the customer made. This
    // statement is the ONLY writer of that column — it is deliberately absent from
    // `RESERVATION_COLUMNS`, so no whole-row upsert can rewind it from a stale copy of the row.
    await this.#pool.query(
      `update reservations
          set payment_intent_ids = case
                when $2::text is null then payment_intent_ids
                else array_append(coalesce(payment_intent_ids, '{}'::text[]), $2::text)
              end,
              checkout_attempts = checkout_attempts + 1,
              booking_invoice = case when status = 'pending'
                                     then coalesce($3::jsonb, booking_invoice) else booking_invoice end,
              updated_at = case when status = 'pending'
                                then coalesce($4, updated_at) else updated_at end,
              customer_name = case when status = 'pending' then $5 else customer_name end,
              party_size = case when status = 'pending' then $6 else party_size end,
              email = case when status = 'pending' then $7 else email end,
              phone = case when status = 'pending' then $8 else phone end,
              balance_due_at = case when status = 'pending' then $9 else balance_due_at end,
              balance_release_at = case when status = 'pending' then $10 else balance_release_at end,
              stripe_customer_id = coalesce(stripe_customer_id, $11)
        where id = $1`,
      [
        attempt.id,
        paymentIntentId,
        // `coalesce` on these two, not a bare assignment: an attempt arriving without an invoice
        // must leave the frozen one standing rather than null it. The three optional ANSWERS below
        // are the opposite — a cleared email is an answer, so NULL lands.
        attempt.invoice ? JSON.stringify(attempt.invoice) : null,
        attempt.updatedAt ?? null,
        attempt.customerName,
        attempt.partySize,
        attempt.email ?? null,
        attempt.phone ?? null,
        // The balance dates are the invoice's: set with a deposit, cleared (NULL lands) when the
        // attempt has none (issue #1250). The customer is written once and the first is kept.
        attempt.balanceDueAt ?? null,
        attempt.balanceReleaseAt ?? null,
        attempt.stripeCustomerId ?? null,
      ],
    );
  }

  async saveStripeCustomerId(reservationId: ReservationId, customerId: string): Promise<void> {
    await this.#pool.query(
      `update reservations set stripe_customer_id = coalesce(stripe_customer_id, $2) where id = $1`,
      [reservationId, customerId],
    );
  }

  // ── The reconciler (issue #1236, migration 20261127162343) ─────────────────────────────────
  async listCheckoutsToCheck(liveSince: string): Promise<Reservation[]> {
    // "Timed out" is `isLivePending` being false, in SQL: a public (`muster`) pending row reserved at
    // or before `liveSince`. An admin-source row never times out (DEC-163), and a row with no
    // `reserved_at` is off the list. Compared as instants, like `listBalancesDue`.
    const { rows } = await this.#pool.query(
      `select * from reservations
        where status = 'pending'
          and source = 'muster'
          and reserved_at is not null
          and reserved_at::timestamptz <= $1::timestamptz
          and coalesce(array_length(payment_intent_ids, 1), 0) > 0
          and payment_checked_at is null
        order by reserved_at::timestamptz, id`,
      [liveSince],
    );
    return rows.map(toReservation);
  }
  async markPaymentChecked(reservationId: ReservationId, at: string): Promise<void> {
    await this.#pool.query(
      `update reservations set payment_checked_at = $2 where id = $1 and payment_checked_at is null`,
      [reservationId, at],
    );
  }

  // ── The scheduled balance charge (issue #1254, migration 20261119132310) ────────────────────
  async listBalancesDue(now: string): Promise<Reservation[]> {
    // Due has come and release has not. The dates are ISO-8601 UTC text (house style), compared as
    // instants so a stored value's precision cannot change the answer. Owing, disputes and the saved
    // card are the job's checks, not the query's.
    const { rows } = await this.#pool.query(
      `select * from reservations
        where status = 'booked'
          and balance_due_at is not null
          and balance_release_at is not null
          and balance_due_at::timestamptz <= $1::timestamptz
          and $1::timestamptz < balance_release_at::timestamptz
        order by balance_due_at::timestamptz, id`,
      [now],
    );
    return rows.map(toReservation);
  }
  async claimBalanceAttempt(input: {
    reservationId: ReservationId;
    attempt: number;
    at: string;
    staleBefore?: string;
  }): Promise<boolean> {
    // The claim is the primary key: of two ticks inserting the same attempt, one gets the row and
    // `returning` tells it so; the other gets nothing and must not charge. A reservation that does
    // not exist violates the foreign key and throws.
    //
    // DEC-202: with `staleBefore`, a conflicting row that is unfinished and claimed strictly before it
    // is taken over by the same statement — the update resets `attempted_at`, so of two reclaimers the
    // second re-evaluates the `where` against the reset row and gets nothing. A null `staleBefore`
    // compares to null, so the `where` never holds and a claimed attempt stays claimed.
    const { rowCount } = await this.#pool.query(
      `insert into balance_charge_attempts (reservation_id, attempt, attempted_at)
       values ($1,$2,$3)
       on conflict (reservation_id, attempt) do update
         set attempted_at = excluded.attempted_at
         where balance_charge_attempts.outcome is null
           and balance_charge_attempts.attempted_at::timestamptz < $4::timestamptz
       returning reservation_id`,
      [input.reservationId, input.attempt, input.at, input.staleBefore ?? null],
    );
    return (rowCount ?? 0) > 0;
  }
  async finishBalanceAttempt(input: {
    reservationId: ReservationId;
    attempt: number;
    outcome: "succeeded" | "declined" | "needs_approval";
    declineCode?: string;
  }): Promise<void> {
    await this.#pool.query(
      `update balance_charge_attempts set outcome = $3, decline_code = $4
        where reservation_id = $1 and attempt = $2`,
      [input.reservationId, input.attempt, input.outcome, input.declineCode ?? null],
    );
  }
  async releaseBalanceAttempt(input: { reservationId: ReservationId; attempt: number }): Promise<void> {
    await this.#pool.query(
      "delete from balance_charge_attempts where reservation_id = $1 and attempt = $2",
      [input.reservationId, input.attempt],
    );
  }
  async listBalanceAttempts(reservationId: ReservationId): Promise<BalanceChargeAttempt[]> {
    const { rows } = await this.#pool.query(
      "select * from balance_charge_attempts where reservation_id = $1 order by attempt",
      [reservationId],
    );
    return rows.map(toBalanceAttempt);
  }
  async listAllBalanceAttempts(): Promise<BalanceChargeAttempt[]> {
    const { rows } = await this.#pool.query(
      "select * from balance_charge_attempts order by reservation_id, attempt",
    );
    return rows.map(toBalanceAttempt);
  }
  async saveBalancePaymentIntentId(reservationId: ReservationId, intentId: string): Promise<void> {
    // Overwrites (a second call replaces the first); the id joins `payment_intent_ids` once, so a
    // decline's trail row finds the booking and a cancel retires the intent with the rest.
    await this.#pool.query(
      `update reservations
          set balance_payment_intent_id = $2::text,
              payment_intent_ids = case
                when $2::text = any(coalesce(payment_intent_ids, '{}'::text[])) then payment_intent_ids
                else array_append(coalesce(payment_intent_ids, '{}'::text[]), $2::text)
              end
        where id = $1`,
      [reservationId, intentId],
    );
  }

  async claimConfirmationSend(reservationId: ReservationId, atIso: string): Promise<boolean> {
    // **The claim is the `where … is null`, and `returning` is how we learn whether we won it.**
    // One statement, so two callers racing — the signed webhook and `/book/success`, which fire
    // seconds apart on every ordinary booking — cannot both come back true. The loser gets zero
    // rows and must not send. A read-then-act version let both send (`@code-review`).
    const { rowCount } = await this.#pool.query(
      `update reservations
          set confirmation_sent_at = $2
        where id = $1
          and confirmation_sent_at is null
        returning id`,
      [reservationId, atIso],
    );
    return (rowCount ?? 0) > 0;
  }

  async releaseConfirmationSend(reservationId: ReservationId): Promise<void> {
    // Unconditional: only the caller that won the claim calls this, and only when its send did
    // not happen. Clearing a column already null is a harmless no-op.
    await this.#pool.query(
      `update reservations set confirmation_sent_at = null where id = $1`,
      [reservationId],
    );
  }

  // ── The confirmation retry (issue #1239, migration 20261129203442) ───────
  async markConfirmationFailed(reservationId: ReservationId, atIso: string): Promise<void> {
    await this.#pool.query(
      `update reservations set confirmation_failed_at = $2 where id = $1 and confirmation_failed_at is null`,
      [reservationId, atIso],
    );
  }
  async clearConfirmationFailed(reservationId: ReservationId): Promise<void> {
    await this.#pool.query(`update reservations set confirmation_failed_at = null where id = $1`, [
      reservationId,
    ]);
  }
  async listConfirmationsToRetry(): Promise<Reservation[]> {
    // Oldest failure first, as an instant: the text column is ISO-8601 UTC but is compared as one
    // anyway, like `listBalancesDue`.
    const { rows } = await this.#pool.query(
      `select * from reservations
        where status = 'booked'
          and confirmation_failed_at is not null
          and confirmation_sent_at is null
        order by confirmation_failed_at::timestamptz, id`,
    );
    return rows.map(toReservation);
  }

  // ── Refund records (issue #1278, migration 20261126041707) ──────────────────────────────────
  // The record is the lock: the partial unique index `refund_records_one_unfinished_per_booking`
  // allows one unfinished record per booking, the sold-out reason excepted.
  async createRefundRecord(record: NewRefundRecord): Promise<{ created: boolean }> {
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      // No conflict target, so both the primary key (the id exists) and the partial unique index (the
      // booking already has an unfinished record) answer `created: false` rather than throwing.
      const { rowCount } = await client.query(
        `insert into refund_records
           (id, reservation_id, reason, actor_kind, actor_id, asked_cents, quoted_cents,
            expected_refunded_cents, created_at, claimed_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
         on conflict do nothing`,
        refundRecordValues(record),
      );
      if ((rowCount ?? 0) === 0) {
        await client.query("rollback");
        return { created: false };
      }
      await insertRefundLegs(client, record.id, record.legs ?? []);
      await client.query("commit");
      return { created: true };
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }
  async getRefundRecord(id: RefundRecordId): Promise<RefundRecord | null> {
    const { rows } = await this.#pool.query("select * from refund_records where id = $1", [id]);
    if (!rows[0]) return null;
    return (await this.#withRefundLegs(rows))[0] ?? null;
  }
  async saveRefundLegs(recordId: RefundRecordId, legs: RefundLeg[]): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      // First write wins. The record row is the lock, so two savers cannot both see "no legs".
      const locked = await client.query("select id from refund_records where id = $1 for update", [recordId]);
      const existing = await client.query("select 1 from refund_legs where record_id = $1 limit 1", [recordId]);
      if ((locked.rowCount ?? 0) > 0 && (existing.rowCount ?? 0) === 0) {
        await insertRefundLegs(client, recordId, legs);
      }
      await client.query("commit");
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }
  async claimRefundRecord(input: { id: RefundRecordId; at: string; staleBefore: string }): Promise<boolean> {
    // One statement: of two claimers, the second re-evaluates the `where` against the reset claim and
    // gets nothing. Strictly before `staleBefore`, the test `claimBalanceAttempt` uses.
    const { rowCount } = await this.#pool.query(
      `update refund_records set claimed_at = $2
        where id = $1 and state = 'unfinished' and claimed_at::timestamptz < $3::timestamptz`,
      [input.id, input.at, input.staleBefore],
    );
    return (rowCount ?? 0) > 0;
  }
  async finishRefundLeg(input: {
    recordId: RefundRecordId;
    paymentIntentId: string;
    outcome: "moved" | "refused";
    refundId?: string;
  }): Promise<void> {
    // A bank failure is the last word on a leg: a late write of the send's own result never undoes it.
    await this.#pool.query(
      `update refund_legs set outcome = $3, refund_id = coalesce($4, refund_id)
        where record_id = $1 and payment_intent_id = $2 and outcome is distinct from 'failed_later'`,
      [input.recordId, input.paymentIntentId, input.outcome, input.refundId ?? null],
    );
  }
  async markRefundLegFailedLater(input: {
    recordId: RefundRecordId;
    paymentIntentId: string;
    at: string;
  }): Promise<boolean> {
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      // The leg row is the lock: two deliveries of the same event serialize here, and the second
      // re-reads a leg that is no longer `moved`.
      const found = await client.query(
        `select cents from refund_legs
          where record_id = $1 and payment_intent_id = $2 and outcome = 'moved' for update`,
        [input.recordId, input.paymentIntentId],
      );
      const cents = found.rows[0]?.cents as number | undefined;
      if (cents === undefined) {
        await client.query("rollback");
        return false;
      }
      await client.query(
        `update refund_legs set outcome = 'failed_later', failed_at = $3
          where record_id = $1 and payment_intent_id = $2`,
        [input.recordId, input.paymentIntentId, input.at],
      );
      await client.query(
        `update refund_records
            set moved_cents = greatest(moved_cents - $2, 0),
                short_reason = case when state = 'short' then short_reason else 'failed_later' end,
                state = 'short'
          where id = $1`,
        [input.recordId, cents],
      );
      await client.query("commit");
      return true;
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }
  async finishRefundRecord(input: {
    id: RefundRecordId;
    state: "whole" | "short";
    movedCents: number;
    shortReason?: string;
    at: string;
  }): Promise<void> {
    await this.#pool.query(
      `update refund_records
          set state = $2, moved_cents = $3, short_reason = $4, finished_at = $5
        where id = $1`,
      [input.id, input.state, input.movedCents, input.shortReason ?? null, input.at],
    );
  }
  async listUnfinishedRefundRecords(): Promise<RefundRecord[]> {
    const { rows } = await this.#pool.query(
      "select * from refund_records where state = 'unfinished' order by created_at, id",
    );
    return this.#withRefundLegs(rows);
  }
  async listRefundRecordsFor(reservationId: ReservationId): Promise<RefundRecord[]> {
    const { rows } = await this.#pool.query(
      "select * from refund_records where reservation_id = $1 order by created_at, id",
      [reservationId],
    );
    return this.#withRefundLegs(rows);
  }
  async claimRefundNotice(id: RefundRecordId, at: string): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      "update refund_records set notice_claimed_at = $2 where id = $1 and notice_claimed_at is null",
      [id, at],
    );
    return (rowCount ?? 0) > 0;
  }
  async markRefundNoticeSent(id: RefundRecordId, at: string): Promise<void> {
    await this.#pool.query("update refund_records set notice_sent_at = $2 where id = $1", [id, at]);
  }
  async claimRefundAlert(
    id: RefundRecordId,
    kind: "short" | "gave_up" | "notice_in_doubt" | "sold_out_unknown",
    _at: string,
  ): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `update refund_records set alerts_claimed = array_append(alerts_claimed, $2::text)
        where id = $1 and not ($2::text = any(alerts_claimed))`,
      [id, kind],
    );
    return (rowCount ?? 0) > 0;
  }
  async lowerPaymentRefunded(id: PaymentId, byCents: number): Promise<void> {
    // The status moves with the total, as `markPaymentRefunded`'s does, and only on a row that is
    // refunded or partly refunded: a disputed or plain succeeded row has nothing to lower.
    await this.#pool.query(
      `update payments
          set refunded_cents = greatest(coalesce(refunded_cents, 0) - $2, 0),
              status = case when greatest(coalesce(refunded_cents, 0) - $2, 0) > 0
                            then 'partially_refunded' else 'succeeded' end
        where id = $1 and status in ('refunded', 'partially_refunded')`,
      [id, byCents],
    );
  }
  async #withRefundLegs(records: any[]): Promise<RefundRecord[]> {
    if (records.length === 0) return [];
    const { rows } = await this.#pool.query(
      "select * from refund_legs where record_id = any($1::text[]) order by record_id, position",
      [records.map((r) => r.id)],
    );
    return records.map((r) => toRefundRecord(r, rows.filter((l) => l.record_id === r.id).map(toRefundLeg)));
  }

  // ── Recovery throttle (issue #460) ────────────────────────────────────────
  /** Delete-if-expired then insert, in one short transaction with no network call inside it —
   *  the same delete-if-expired-then-insert shape. The primary key is the mutex; `on conflict do
   *  nothing` + `returning` decides the winner without raising. */
  async claimRecoverySend(
    contactKey: string,
    nowIso: string,
    cooldownUntilIso: string,
  ): Promise<{ claimed: boolean }> {
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      // Sweeps EVERY expired row, not just this key's. Deleting only the incoming key would let
      // the table grow without bound: each novel contact leaves a row that is never revisited,
      // and an attacker can mint unlimited valid-looking addresses. One indexed delete per claim
      // keeps it to roughly "contacts that tried in the last 15 minutes".
      await client.query("delete from recovery_throttle where cooldown_until <= $1", [nowIso]);
      const { rows } = await client.query(
        `insert into recovery_throttle (contact_key, claimed_at, cooldown_until)
         values ($1,$2,$3)
         on conflict do nothing
         returning contact_key`,
        [contactKey, nowIso, cooldownUntilIso],
      );
      await client.query("commit");
      return { claimed: rows.length > 0 };
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }

  // ── Gratuity (12.3, DEC-124) ────────────────────────────────────────────────
  async saveGratuity(g: Gratuity): Promise<void> {
    await this.#pool.query(
      // Deterministic id ⇒ idempotent; a re-delivered webhook must not double-count.
      `insert into gratuity(id, event_id, reservation_id, kind, amount_cents, bps, stripe_checkout_session_id, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (id) do nothing`,
      [
        g.id,
        g.eventId,
        g.reservationId,
        g.kind,
        g.amountCents,
        g.bps ?? null,
        g.stripeCheckoutSessionId ?? null,
        g.createdAt,
      ],
    );
  }
  async listGratuitiesForEvent(eventId: EventId): Promise<Gratuity[]> {
    const { rows } = await this.#pool.query(
      "select * from gratuity where event_id=$1",
      [eventId],
    );
    return rows.map(toGratuity);
  }
  async listGratuitiesForReservation(reservationId: ReservationId): Promise<Gratuity[]> {
    // Keyed on the booking, not its event (issue #1048) — a pending or cancelled row has no
    // event. `id` breaks created_at ties so the order matches the in-memory adapter's.
    const { rows } = await this.#pool.query(
      "select * from gratuity where reservation_id=$1 order by created_at asc, id asc",
      [reservationId],
    );
    return rows.map(toGratuity);
  }
  async listAllGratuities(): Promise<Gratuity[]> {
    const { rows } = await this.#pool.query("select * from gratuity");
    return rows.map(toGratuity);
  }

  // ── Shifts ─────────────────────────────────────────────────────────────────
  async saveShift(s: Shift): Promise<void> {
    await this.#pool.query(
      `insert into shifts(id, vessel_id, date, state, event_ids, split_cut_time, earliest_start)
         values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (id) do update set vessel_id=excluded.vessel_id, date=excluded.date,
         state=excluded.state, event_ids=excluded.event_ids,
         split_cut_time=excluded.split_cut_time,
         earliest_start=excluded.earliest_start`,
      [
        s.id,
        s.vesselId,
        s.date,
        s.state,
        JSON.stringify(s.eventIds),
        s.splitCutTime ?? null,
        s.earliestStart ?? null,
      ],
    );
  }
  async getShift(id: ShiftId): Promise<Shift | null> {
    const { rows } = await this.#pool.query("select * from shifts where id=$1", [
      id,
    ]);
    return rows[0] ? toShift(rows[0]) : null;
  }
  async listShifts(): Promise<Shift[]> {
    const { rows } = await this.#pool.query("select * from shifts");
    return rows.map(toShift);
  }
  async removeShift(id: ShiftId): Promise<void> {
    await this.#pool.query("delete from shifts where id=$1", [id]);
  }

  // ── Seats ──────────────────────────────────────────────────────────────────
  async saveSeat(s: Seat): Promise<void> {
    await this.#pool.query(
      `insert into seats(id, shift_id, role, kind, state, assigned_crew_member_id, acquired_via, override) values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (id) do update set shift_id=excluded.shift_id, role=excluded.role, kind=excluded.kind,
         state=excluded.state, assigned_crew_member_id=excluded.assigned_crew_member_id, acquired_via=excluded.acquired_via,
         override=excluded.override`,
      [s.id, s.shiftId, s.role, s.kind, s.state, s.assignedCrewMemberId ?? null, s.acquiredVia ?? null, s.override ?? null],
    );
  }
  async getSeat(id: SeatId): Promise<Seat | null> {
    const { rows } = await this.#pool.query("select * from seats where id=$1", [
      id,
    ]);
    return rows[0] ? toSeat(rows[0]) : null;
  }
  async listSeatsForShift(shiftId: ShiftId): Promise<Seat[]> {
    const { rows } = await this.#pool.query(
      "select * from seats where shift_id=$1",
      [shiftId],
    );
    return rows.map(toSeat);
  }
  async listAllSeats(): Promise<Seat[]> {
    const { rows } = await this.#pool.query("select * from seats");
    return rows.map(toSeat);
  }
  async saveSeatIfState(seat: Seat, expectedState: SeatState): Promise<boolean> {
    // Atomic compare-and-swap (REQ-CLAIM-1, DEC-020): the `and state=$expected`
    // predicate is evaluated under the row lock the UPDATE takes, so of two
    // concurrent claims only the first to commit matches — the second sees the
    // already-changed state and updates zero rows.
    const { rowCount } = await this.#pool.query(
      `update seats set role=$2, kind=$3, state=$4, assigned_crew_member_id=$5, acquired_via=$7
       where id=$1 and state=$6`,
      [
        seat.id,
        seat.role,
        seat.kind,
        seat.state,
        seat.assignedCrewMemberId ?? null,
        expectedState,
        seat.acquiredVia ?? null,
      ],
    );
    return rowCount === 1;
  }
  async removeSeat(id: SeatId): Promise<void> {
    await this.#pool.query("delete from seats where id=$1", [id]);
  }

  // ── Asks ───────────────────────────────────────────────────────────────────
  async saveAsk(a: Ask): Promise<void> {
    await this.#pool.query(
      `insert into asks(id, seat_id, crew_member_id, channel, sent_at, responded_at, response, type, decision_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (id) do update set seat_id=excluded.seat_id, crew_member_id=excluded.crew_member_id,
         channel=excluded.channel, sent_at=excluded.sent_at, responded_at=excluded.responded_at,
         response=excluded.response, type=excluded.type, decision_by=excluded.decision_by`,
      [
        a.id,
        a.seatId,
        a.crewMemberId,
        a.channel,
        a.sentAt,
        a.respondedAt ?? null,
        a.response ?? null,
        a.type ?? null,
        a.decisionBy ?? null,
      ],
    );
  }
  async getAsk(id: AskId): Promise<Ask | null> {
    const { rows } = await this.#pool.query("select * from asks where id=$1", [
      id,
    ]);
    return rows[0] ? toAsk(rows[0]) : null;
  }
  async listAsksForSeat(seatId: SeatId): Promise<Ask[]> {
    const { rows } = await this.#pool.query(
      "select * from asks where seat_id=$1",
      [seatId],
    );
    return rows.map(toAsk);
  }
  async listAllAsks(): Promise<Ask[]> {
    const { rows } = await this.#pool.query("select * from asks");
    return rows.map(toAsk);
  }
  async removeAsk(id: AskId): Promise<void> {
    await this.#pool.query("delete from asks where id=$1", [id]);
  }

  // ── Admins (auth identity + per-person revoke — DEC-092) ───────────────────
  async saveAdmin(a: Admin): Promise<void> {
    await this.#pool.query(
      `insert into admins(id, handle, name, active, created_at, deactivated_at)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (id) do update set
         handle=excluded.handle, name=excluded.name, active=excluded.active,
         created_at=excluded.created_at, deactivated_at=excluded.deactivated_at`,
      [a.id, a.handle, a.name, a.active, a.createdAt, a.deactivatedAt],
    );
  }
  async getAdmin(id: string): Promise<Admin | null> {
    const { rows } = await this.#pool.query(
      "select * from admins where id=$1",
      [id],
    );
    return rows[0] ? toAdmin(rows[0]) : null;
  }
  async getAdminByHandle(handle: string): Promise<Admin | null> {
    const { rows } = await this.#pool.query(
      "select * from admins where handle=$1",
      [handle],
    );
    return rows[0] ? toAdmin(rows[0]) : null;
  }
  async listAdmins(): Promise<Admin[]> {
    const { rows } = await this.#pool.query("select * from admins order by handle");
    return rows.map(toAdmin);
  }

  // ── Login codes (crew self-serve sign-in — DEC-081) ────────────────────────
  async saveLoginCode(c: LoginCode): Promise<void> {
    await this.#pool.query(
      // The re-mint deliberately does NOT touch failed_since / failed_in_window. Resetting
      // `attempts` here is correct — it caps guesses against one code — but carrying that
      // reset to the window would recreate the exact hole DEC-142 closes: mint, guess, mint,
      // guess, forever. The window is only ever advanced by `claimLoginAttempt`, which is
      // also the only place that can age it out. (#522 sweep 2)
      // The window columns are in the INSERT list but deliberately absent from the
      // `do update set` — a first insert round-trips whatever the caller passed (parity
      // with the in-memory double, which spreads the record), while a re-mint leaves the
      // stored window alone. Nothing in `requestLoginCode` sets them today; the asymmetry
      // is a divergence the contract suite would have advertised as parity anyway.
      `insert into login_codes(subject_kind, subject_id, code_hash, created_at, expires_at, attempts,
         failed_since, failed_in_window, consumed_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (subject_kind, subject_id) do update set
         code_hash=excluded.code_hash, created_at=excluded.created_at,
         expires_at=excluded.expires_at, attempts=excluded.attempts,
         consumed_at=excluded.consumed_at`,
      [
        c.subjectKind,
        c.subjectId,
        c.codeHash,
        c.createdAt,
        c.expiresAt,
        c.attempts,
        c.failedSince ?? null,
        c.failedInWindow ?? null,
        c.consumedAt ?? null,
      ],
    );
  }
  async getLoginCode(
    subjectKind: AuthSubjectKind,
    subjectId: string,
  ): Promise<LoginCode | null> {
    const { rows } = await this.#pool.query(
      "select * from login_codes where subject_kind=$1 and subject_id=$2",
      [subjectKind, subjectId],
    );
    return rows[0] ? toLoginCode(rows[0]) : null;
  }
  async consumeLoginCodeIfUnused(
    subjectKind: AuthSubjectKind,
    subjectId: string,
    consumedAt: string,
  ): Promise<boolean> {
    // Single-use CAS, the magic-token precedent: the `and consumed_at is null`
    // predicate under the row lock means only the first of two concurrent
    // submits commits a non-zero update.
    const { rowCount } = await this.#pool.query(
      `update login_codes set consumed_at=$3
       where subject_kind=$1 and subject_id=$2 and consumed_at is null`,
      [subjectKind, subjectId, consumedAt],
    );
    return rowCount === 1;
  }
  async claimLoginAttempt(
    subjectKind: AuthSubjectKind,
    subjectId: string,
    maxAttempts: number,
    window: FailureWindow,
    presentedCodeHash: string,
  ): Promise<{ codeHash: string; expiresAt: string; attempts: number } | null> {
    // Guarded increment: the `attempts < $3` predicate under the row lock means
    // K concurrent claims serialize and only the first `maxAttempts` succeed — the
    // rest return no row. Race-safe brute-force ceiling (#297).
    //
    // The window bound rides the SAME statement (DEC-142, #522). The staleness predicate
    // is spelled out at each of its three uses — the guard, the new `failed_since`, and
    // the reset-or-increment — rather than computed once in a CTE.
    //
    // That repetition is deliberate and it is the correctness-critical part. A CTE reads
    // under the statement's snapshot, and when the UPDATE blocks on a row another
    // transaction is changing, Postgres re-evaluates the plan against the NEW tuple —
    // but only for references to the target relation. A CTE's value is not refreshed. So
    // concurrent claims at a window rollover would every one of them see `stale = true`,
    // take the `then 1` arm, and leave the counter at 1 after N failures. Bounded by
    // MAX_ATTEMPTS rather than unbounded, but it is exactly the disagreement the CTE was
    // supposed to prevent, in the one statement whose whole job is race-safety.
    // Every predicate below reads `login_codes` directly, so all of them re-evaluate.
    //
    // A stale window is treated as absent: the claim is allowed and the window restarts.
    //
    // The presented hash ($7) makes the window gate apply to GUESSES, not to the code (#801). A
    // correct code (`code_hash = $7`) claims past the window bound and leaves the window counter
    // untouched — a success is not a failure, so it must neither be refused by nor advance the
    // window. Wrong guesses hit none of the `code_hash = $7` arms, so they are bounded exactly as
    // before. `attempts < $3` stays an independent AND: a code already spent on `maxAttempts`
    // wrong guesses is dead even to a correct one (DEC-081).
    const { rows } = await this.#pool.query(
      `update login_codes set
         attempts = attempts + 1,
         failed_since = case
                          when code_hash = $7 then failed_since
                          when failed_since is null or failed_since < $5 then $6
                          else failed_since end,
         failed_in_window = case
                          when code_hash = $7 then coalesce(failed_in_window, 0)
                          when failed_since is null or failed_since < $5 then 1
                          else coalesce(failed_in_window, 0) + 1 end
       where subject_kind=$1 and subject_id=$2
         and consumed_at is null
         and attempts < $3
         and (code_hash = $7 or failed_since is null or failed_since < $5 or coalesce(failed_in_window, 0) < $4)
       returning code_hash, expires_at, attempts`,
      [subjectKind, subjectId, maxAttempts, window.max, window.startsAt, window.now, presentedCodeHash],
    );
    return rows[0]
      ? {
          codeHash: rows[0].code_hash,
          expiresAt: rows[0].expires_at,
          attempts: rows[0].attempts,
        }
      : null;
  }

  // ── Calendar feeds (crew iCal subscription — #355, DEC-098) ────────────────
  async saveCalendarFeed(feed: CalendarFeed): Promise<void> {
    await this.#pool.query(
      `insert into calendar_feeds(crew_member_id, token_hash, created_at, last_polled_at)
       values ($1,$2,$3,$4)
       on conflict (crew_member_id) do update set
         token_hash=excluded.token_hash, created_at=excluded.created_at,
         last_polled_at=excluded.last_polled_at`,
      [feed.crewMemberId, feed.tokenHash, feed.createdAt, feed.lastPolledAt ?? null],
    );
  }
  async getCalendarFeedByTokenHash(tokenHash: string): Promise<CalendarFeed | null> {
    const { rows } = await this.#pool.query(
      "select * from calendar_feeds where token_hash=$1",
      [tokenHash],
    );
    return rows[0] ? toCalendarFeed(rows[0]) : null;
  }
  async getCalendarFeedForCrew(
    crewMemberId: CrewMemberId,
  ): Promise<CalendarFeed | null> {
    const { rows } = await this.#pool.query(
      "select * from calendar_feeds where crew_member_id=$1",
      [crewMemberId],
    );
    return rows[0] ? toCalendarFeed(rows[0]) : null;
  }
  async deleteCalendarFeed(crewMemberId: CrewMemberId): Promise<void> {
    await this.#pool.query("delete from calendar_feeds where crew_member_id=$1", [
      crewMemberId,
    ]);
  }
  async touchCalendarFeedPoll(tokenHash: string, polledAt: string): Promise<void> {
    await this.#pool.query(
      "update calendar_feeds set last_polled_at=$2 where token_hash=$1",
      [tokenHash, polledAt],
    );
  }

  // ── Reliability log (append-only — DEC-008) ───────────────────────────────
  async logReliabilityEvent(e: ReliabilityEvent): Promise<void> {
    await this.#pool.query(
      `insert into reliability_events(id, crew_member_id, type, timestamp, metadata)
       values ($1,$2,$3,$4,$5)`,
      [e.id, e.crewMemberId, e.type, e.timestamp, JSON.stringify(e.metadata)],
    );
  }
  async reliabilityEventsFor(
    crewMemberId: CrewMemberId,
  ): Promise<ReliabilityEvent[]> {
    const { rows } = await this.#pool.query(
      "select * from reliability_events where crew_member_id=$1 order by seq",
      [crewMemberId],
    );
    return rows.map(toReliability);
  }
  async listAllReliabilityEvents(): Promise<ReliabilityEvent[]> {
    const { rows } = await this.#pool.query(
      "select * from reliability_events order by timestamp desc, seq desc",
    );
    return rows.map(toReliability);
  }

  async appendAuditEvent(e: AuditEvent): Promise<void> {
    await this.#pool.query(
      `insert into audit_events(id, crew_member_id, actor_kind, actor_id, type, timestamp, metadata)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        e.id,
        e.crewMemberId,
        e.actorKind,
        e.actorId ?? null,
        e.type,
        e.timestamp,
        JSON.stringify(e.metadata),
      ],
    );
  }
  async listAuditEvents(): Promise<AuditEvent[]> {
    const { rows } = await this.#pool.query(
      "select * from audit_events order by timestamp desc, seq desc",
    );
    return rows.map(toAudit);
  }

  async appendTrailEvent(e: TrailEvent): Promise<void> {
    // `on conflict do nothing`, unlike appendAuditEvent above. These emitters sit on
    // at-least-once delivery paths, so a duplicate id is an expected event rather than
    // a defect — and the first write is the one that happened. An upsert here would let
    // a redelivery rewrite the record of what occurred, which is not a trail.
    await this.#pool.query(
      `insert into reservation_trail(id, reservation_id, payment_intent_id, actor_kind, actor_id, type, timestamp, metadata)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (id) do nothing`,
      [
        e.id,
        e.reservationId ?? null,
        e.paymentIntentId ?? null,
        e.actorKind,
        e.actorId ?? null,
        e.type,
        e.timestamp,
        JSON.stringify(e.metadata),
      ],
    );
  }
  async listTrailEvents(): Promise<TrailEvent[]> {
    const { rows } = await this.#pool.query(
      "select * from reservation_trail order by timestamp desc, seq desc",
    );
    return rows.map(toTrail);
  }
  async listTrailEventsFor(
    reservationId: ReservationId,
    paymentIntentIds: readonly string[],
  ): Promise<TrailEvent[]> {
    // EITHER key (issue #1048). `reservation_trail_res_time_idx` and `…_pi_time_idx` both
    // exist, and the planner can use one per leg of the OR.
    //
    // `= any($2)` rather than an interpolated `in (…)` list: the array is one bound parameter
    // whatever its length, so nothing here is built by string concatenation. An empty array is
    // legal and matches nothing, which is the right answer for a row that never minted an intent.
    //
    // ASCENDING, unlike `listTrailEvents` above — this feeds a per-booking history and reads
    // oldest-first. `seq` breaks ties, so two rows written in the same millisecond keep their
    // insertion order rather than an arbitrary one.
    const { rows } = await this.#pool.query(
      `select * from reservation_trail
        where reservation_id = $1 or payment_intent_id = any($2)
        order by timestamp asc, seq asc`,
      [reservationId, paymentIntentIds.map(String)],
    );
    return rows.map(toTrail);
  }

  async recordSmsConsent(c: SmsConsent): Promise<void> {
    await this.#pool.query(
      `insert into sms_consent(id, crew_member_id, email, phone, disclosure_version, disclosure_text, consented_at)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        c.id,
        c.crewMemberId,
        c.email,
        c.phone,
        c.disclosureVersion,
        c.disclosureText,
        c.consentedAt,
      ],
    );
  }
  async listSmsConsentsForCrew(crewMemberId: CrewMemberId): Promise<SmsConsent[]> {
    const { rows } = await this.#pool.query(
      "select * from sms_consent where crew_member_id=$1 order by seq",
      [crewMemberId],
    );
    return rows.map(toSmsConsent);
  }

  // ── Guest contacts (#345 Part B — upsert-latest by reservation) ────────────
  async recordGuestContact(c: GuestContact): Promise<void> {
    await this.#pool.query(
      `insert into guest_contacts(reservation_id, shift_id, contacted_by, contacted_by_name, contacted_at)
       values ($1,$2,$3,$4,$5)
       on conflict (reservation_id) do update set
         shift_id=excluded.shift_id, contacted_by=excluded.contacted_by,
         contacted_by_name=excluded.contacted_by_name, contacted_at=excluded.contacted_at`,
      [c.reservationId, c.shiftId, c.contactedBy, c.contactedByName, c.contactedAt],
    );
  }
  async listGuestContactsForShift(shiftId: ShiftId): Promise<GuestContact[]> {
    const { rows } = await this.#pool.query(
      "select * from guest_contacts where shift_id=$1",
      [shiftId],
    );
    return rows.map(toGuestContact);
  }

  // ── Engine pause flag (operator control — #124, DEC-054) ───────────────────
  async isEnginePaused(): Promise<boolean> {
    const { rows } = await this.#pool.query(
      "select value from app_settings where key='engine_paused'",
    );
    // Absent ⇒ running (DEC-054): no row means no one has touched the switch,
    // which for an autonomous engine must mean ON. Only an explicit "true" pauses.
    return rows[0]?.value === "true";
  }
  async setEnginePaused(paused: boolean, at: string): Promise<void> {
    await this.#pool.query(
      `insert into app_settings(key, value, updated_at) values ('engine_paused', $1, $2)
       on conflict (key) do update set value=excluded.value, updated_at=excluded.updated_at`,
      [paused ? "true" : "false", at],
    );
  }

  // ── Self-claim confirm-gate flag (DEC-075) ─────────────────────────────────
  async selfClaimRequiresConfirmation(): Promise<boolean> {
    const { rows } = await this.#pool.query(
      "select value from app_settings where key='self_claim_requires_confirmation'",
    );
    // Absent ⇒ auto-lock (DEC-075): no row means no one has set the gate, the MVP
    // default. Only an explicit "true" routes a self-claim toward the reserved tier.
    return rows[0]?.value === "true";
  }
  async setSelfClaimRequiresConfirmation(
    value: boolean,
    at: string,
  ): Promise<void> {
    await this.#pool.query(
      `insert into app_settings(key, value, updated_at) values ('self_claim_requires_confirmation', $1, $2)
       on conflict (key) do update set value=excluded.value, updated_at=excluded.updated_at`,
      [value ? "true" : "false", at],
    );
  }

  // ── Import-run audit (#128, DEC-056) ───────────────────────────────────────
  async saveImportRun(run: ImportRun, items: ImportRunItem[]): Promise<void> {
    // One run + its identity rows are a unit — write them in a transaction so a
    // mid-write failure never leaves a run with half its items (or vice versa).
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      await client.query(
        `insert into import_runs(id, source, ran_at, window_start, window_end, summary)
         values ($1,$2,$3,$4,$5,$6)
         on conflict (id) do update set source=excluded.source, ran_at=excluded.ran_at,
           window_start=excluded.window_start, window_end=excluded.window_end, summary=excluded.summary`,
        [
          run.id,
          run.source,
          run.ranAt,
          run.window.start,
          run.window.end,
          JSON.stringify(run.summary),
        ],
      );
      for (const it of items) {
        await client.query(
          `insert into import_run_items(id, run_id, kind, ref_id, label) values ($1,$2,$3,$4,$5)
           on conflict (id) do update set run_id=excluded.run_id, kind=excluded.kind,
             ref_id=excluded.ref_id, label=excluded.label`,
          [it.id, it.runId, it.kind, it.refId, it.label ?? null],
        );
      }
      await client.query("commit");
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }
  async getImportRun(
    id: ImportRunId,
  ): Promise<{ run: ImportRun; items: ImportRunItem[] } | null> {
    const runQ = await this.#pool.query(
      "select * from import_runs where id=$1",
      [id],
    );
    if (!runQ.rows[0]) return null;
    // Zero-padded item ids (`<run>-item-NNNN`) make lexical `order by id` match the
    // in-memory adapter's insertion order — the parity the contract suite checks.
    const itemsQ = await this.#pool.query(
      "select * from import_run_items where run_id=$1 order by id",
      [id],
    );
    return {
      run: toImportRun(runQ.rows[0]),
      items: itemsQ.rows.map(toImportRunItem),
    };
  }
  async listImportRuns(limit: number): Promise<ImportRun[]> {
    // id desc breaks ran_at ties deterministically — matches the in-memory
    // adapter's secondary sort so the contract's parity check is real.
    const { rows } = await this.#pool.query(
      "select * from import_runs order by ran_at desc, id desc limit $1",
      [limit],
    );
    return rows.map(toImportRun);
  }
  async listImportItemsForRef(refId: string): Promise<ImportItemAtRun[]> {
    // The reverse index the table never had (issue #1048) — `ref_id` is the reservation id and
    // nothing queried it. The join is what supplies the clock: the ITEM has no timestamp
    // (0007_import_audit.sql), so every item in a run is dated by the run.
    //
    // No index on `ref_id` and deliberately none added here: this runs once per detail-pane
    // render, never in a loop, and `import_run_items` is a few rows per hourly run. If the
    // trail ever renders a LIST of bookings, that changes and this is the line to revisit.
    const { rows } = await this.#pool.query(
      `select i.kind, i.run_id, i.label, r.ran_at
         from import_run_items i
         join import_runs r on r.id = i.run_id
        where i.ref_id = $1
        order by r.ran_at asc, i.run_id asc, i.id asc`,
      [refId],
    );
    return rows.map((r: any): ImportItemAtRun => ({
      kind: r.kind as ImportRunItemKind,
      runId: asId<"ImportRunId">(r.run_id),
      ranAt: r.ran_at,
      label: r.label ?? null,
    }));
  }

  // ── Messaging (threads / participants / messages — #111, DEC-051) ──────────
  async saveThread(t: Thread): Promise<void> {
    await this.#pool.query(
      `insert into threads(id, tenant_id, kind, scope_ref, created_at) values ($1,$2,$3,$4,$5)
       on conflict (id) do update set tenant_id=excluded.tenant_id, kind=excluded.kind,
         scope_ref=excluded.scope_ref, created_at=excluded.created_at`,
      [t.id, t.tenantId, t.kind, t.scopeRef, t.createdAt],
    );
  }
  async getThread(id: ThreadId): Promise<Thread | null> {
    const { rows } = await this.#pool.query(
      "select * from threads where id=$1",
      [id],
    );
    return rows[0] ? toThread(rows[0]) : null;
  }
  async saveParticipant(p: Participant): Promise<void> {
    await this.#pool.query(
      `insert into thread_participants(id, thread_id, crew_member_id) values ($1,$2,$3)
       on conflict (id) do update set thread_id=excluded.thread_id, crew_member_id=excluded.crew_member_id`,
      [p.id, p.threadId, p.crewMemberId],
    );
  }
  async listParticipantsForThread(threadId: ThreadId): Promise<Participant[]> {
    const { rows } = await this.#pool.query(
      "select * from thread_participants where thread_id=$1",
      [threadId],
    );
    return rows.map(toParticipant);
  }
  async saveMessage(m: Message): Promise<void> {
    await this.#pool.query(
      `insert into messages(id, thread_id, sender_id, sender_kind, body, created_at, priority) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (id) do update set thread_id=excluded.thread_id, sender_id=excluded.sender_id,
         sender_kind=excluded.sender_kind, body=excluded.body, created_at=excluded.created_at,
         priority=excluded.priority`,
      [m.id, m.threadId, m.senderId, m.senderKind, m.body, m.createdAt, m.priority],
    );
  }
  async listMessagesForThread(threadId: ThreadId): Promise<Message[]> {
    // created_at asc, id asc — chronological with a deterministic tie-break that
    // matches the in-memory adapter's secondary sort (the parity the contract checks).
    const { rows } = await this.#pool.query(
      "select * from messages where thread_id=$1 order by created_at, id",
      [threadId],
    );
    return rows.map(toMessage);
  }
  async listThreadsWithMessages(): Promise<Thread[]> {
    // id-sorted for parity with the in-memory adapter; `exists` avoids dragging
    // message rows. Not time-bounded (DEC-070).
    const { rows } = await this.#pool.query(
      "select t.* from threads t where exists (select 1 from messages m where m.thread_id = t.id) order by t.id",
    );
    return rows.map(toThread);
  }
  async listDmThreadsForCrew(crewMemberId: CrewMemberId): Promise<Thread[]> {
    // The participant→thread index (#117, DEC-071). Join through the DM-only
    // participant rows; id-sorted for parity with the in-memory adapter. `kind`
    // is redundant with the join (only DMs persist participants) but pinned
    // explicitly so a future non-DM participant row could never leak in.
    const { rows } = await this.#pool.query(
      `select t.* from threads t
         join thread_participants p on p.thread_id = t.id
        where t.kind = 'dm' and p.crew_member_id = $1
        order by t.id`,
      [crewMemberId],
    );
    return rows.map(toThread);
  }

  // ── Doorbell read / notify state (6.6a, #116, DEC-069) ─────────────────────
  // Thread-scoped, subjectKey-keyed — symmetric with PostgresPresence.lastActiveFor.
  // Two single-writer tables (DEC-069); the `priority` source is the messages column.
  async readStateForThread(threadId: ThreadId): Promise<Map<string, string>> {
    const { rows } = await this.#pool.query<{
      subject_kind: string;
      subject_id: string;
      last_read_at: string;
    }>(
      "select subject_kind, subject_id, last_read_at from message_reads where thread_id=$1",
      [threadId],
    );
    const out = new Map<string, string>();
    for (const r of rows) {
      out.set(subjectKey({ kind: r.subject_kind as AuthSubjectKind, id: r.subject_id }), r.last_read_at);
    }
    return out;
  }
  async notifyStateForThread(threadId: ThreadId): Promise<Map<string, string>> {
    const { rows } = await this.#pool.query<{
      subject_kind: string;
      subject_id: string;
      last_notified_at: string;
    }>(
      "select subject_kind, subject_id, last_notified_at from doorbell_notifications where thread_id=$1",
      [threadId],
    );
    const out = new Map<string, string>();
    for (const r of rows) {
      out.set(subjectKey({ kind: r.subject_kind as AuthSubjectKind, id: r.subject_id }), r.last_notified_at);
    }
    return out;
  }
  async recordRead(threadId: ThreadId, subject: Subject, at: string): Promise<void> {
    await this.#pool.query(
      `insert into message_reads(thread_id, subject_kind, subject_id, last_read_at) values ($1,$2,$3,$4)
       on conflict (thread_id, subject_kind, subject_id) do update set last_read_at=excluded.last_read_at`,
      [threadId, subject.kind, subject.id, at],
    );
  }
  async recordNotification(threadId: ThreadId, subject: Subject, at: string): Promise<void> {
    await this.#pool.query(
      `insert into doorbell_notifications(thread_id, subject_kind, subject_id, last_notified_at) values ($1,$2,$3,$4)
       on conflict (thread_id, subject_kind, subject_id) do update set last_notified_at=excluded.last_notified_at`,
      [threadId, subject.kind, subject.id, at],
    );
  }

  // ---- Crew-facing shift changes (#769, migration 20260825181435) ----

  async recordShiftChanges(records: ShiftChangeRow[]): Promise<void> {
    if (records.length === 0) return;
    // ONE statement for the whole run, not one per row. A `formShifts` run on a busy day emits a
    // record per assigned seat per changed shift, and the caller is already wrapping this in a
    // try/catch that must not become the slowest thing in the tick.
    const values: string[] = [];
    const params: unknown[] = [];
    for (const r of records) {
      const i = params.length;
      values.push(`($${i + 1},$${i + 2},$${i + 3},$${i + 4},$${i + 5},$${i + 6},$${i + 7})`);
      params.push(
        String(r.shiftId),
        String(r.crewMemberId),
        r.changedAt,
        JSON.stringify(r.added.map(String)),
        JSON.stringify(r.removed.map(String)),
        r.startBefore,
        r.startAfter,
      );
    }
    await this.#pool.query(
      `insert into shift_changes(shift_id, crew_member_id, changed_at, added, removed, start_before, start_after)
       values ${values.join(",")}`,
      params,
    );
  }

  async listShiftChanges(
    shiftId: ShiftId,
    crewMemberId: CrewMemberId,
  ): Promise<ShiftChangeRow[]> {
    const { rows } = await this.#pool.query<{
      changed_at: string;
      added: string;
      removed: string;
      start_before: string | null;
      start_after: string | null;
    }>(
      `select changed_at, added, removed, start_before, start_after
         from shift_changes where shift_id=$1 and crew_member_id=$2
        order by changed_at`,
      [String(shiftId), String(crewMemberId)],
    );
    return rows.map((r) => ({
      shiftId,
      crewMemberId,
      changedAt: r.changed_at,
      // A malformed array reads as empty rather than throwing: these columns are written by us
      // and can only be malformed by hand, and the safe failure is a banner that under-claims.
      added: parseIdArray(r.added),
      removed: parseIdArray(r.removed),
      startBefore: r.start_before,
      startAfter: r.start_after,
    }));
  }

  async shiftChangeLastSeen(
    shiftId: ShiftId,
    crewMemberId: CrewMemberId,
  ): Promise<string | null> {
    const { rows } = await this.#pool.query<{ last_seen_at: string }>(
      "select last_seen_at from shift_change_reads where shift_id=$1 and crew_member_id=$2",
      [String(shiftId), String(crewMemberId)],
    );
    return rows[0]?.last_seen_at ?? null;
  }

  async markShiftChangesSeen(
    shiftId: ShiftId,
    crewMemberId: CrewMemberId,
    at: string,
  ): Promise<void> {
    // `greatest` rather than a bare overwrite: two dismisses racing from two tabs must not let
    // the older instant win and re-raise a banner the crew member already cleared.
    await this.#pool.query(
      `insert into shift_change_reads(shift_id, crew_member_id, last_seen_at) values ($1,$2,$3)
       on conflict (shift_id, crew_member_id)
       do update set last_seen_at = greatest(shift_change_reads.last_seen_at, excluded.last_seen_at)`,
      [String(shiftId), String(crewMemberId), at],
    );
  }

  // ── Check-in & waivers (Phase 18.1, migration 20260929183642) ──────────────
  async postWaiverTemplate(t: WaiverTemplate): Promise<"ok" | "date_taken"> {
    // An insert never overwrites: rewriting a scheduled version is `updateWaiverTemplate`'s job.
    // No conflict target, so the unique effective_from (issue #1137) is absorbed too; which of the
    // two refused it is read back by id — our own row means a repeat post, anyone else's a race.
    const { rowCount } = await this.#pool.query(
      `insert into waiver_templates(id, version, body, effective_from, posted_at, posted_by)
       values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
      [t.id, t.version, t.body, t.effectiveFrom, t.postedAt, t.postedBy],
    );
    if (rowCount === 1) return "ok";
    const { rowCount: mine } = await this.#pool.query("select 1 from waiver_templates where id=$1", [t.id]);
    return mine === 1 ? "ok" : "date_taken";
  }
  async updateWaiverTemplate(t: WaiverTemplate, now: string): Promise<"updated" | "locked" | "date_taken"> {
    // The lock is part of the write: a version whose stored effective_from has arrived is not
    // matched, so an edit racing midnight is refused rather than rewriting signed words.
    try {
      const { rowCount } = await this.#pool.query(
        `update waiver_templates set version=$2, body=$3, effective_from=$4, posted_at=$5, posted_by=$6
         where id=$1 and effective_from > $7`,
        [t.id, t.version, t.body, t.effectiveFrom, t.postedAt, t.postedBy, now],
      );
      return rowCount === 1 ? "updated" : "locked";
    } catch (e) {
      // Another version holds the new instant (issue #1137): the statement rolled back whole.
      if ((e as { code?: string; constraint?: string }).constraint === "waiver_templates_effective_from_key") {
        return "date_taken";
      }
      throw e;
    }
  }
  async getWaiverTemplate(id: WaiverTemplateId): Promise<WaiverTemplate | null> {
    const { rows } = await this.#pool.query("select * from waiver_templates where id=$1", [id]);
    return rows[0] ? toWaiverTemplate(rows[0]) : null;
  }
  async listWaiverTemplates(): Promise<WaiverTemplate[]> {
    const { rows } = await this.#pool.query(
      "select * from waiver_templates order by effective_from desc",
    );
    return rows.map(toWaiverTemplate);
  }
  async getCurrentWaiverTemplate(at: string): Promise<WaiverTemplate | null> {
    // ISO-8601 UTC text compares correctly as text — the house convention for instants.
    const { rows } = await this.#pool.query(
      "select * from waiver_templates where effective_from <= $1 order by effective_from desc limit 1",
      [at],
    );
    return rows[0] ? toWaiverTemplate(rows[0]) : null;
  }

  // ── Trip links (Phase 18.3b, migration 20260930204732) ─────────────────────
  async insertTripLink(link: TripLink): Promise<void> {
    // A plain insert: a duplicate code or a second link for the event raises, and the caller
    // decides (DEC-131). Never an upsert — that would hand one trip's link to another.
    await this.#pool.query("insert into trip_links (code, event_id, created_at) values ($1,$2,$3)", [
      link.code,
      link.eventId,
      link.createdAt,
    ]);
  }
  async getTripLinkByCode(code: string): Promise<TripLink | null> {
    const { rows } = await this.#pool.query("select * from trip_links where code=$1", [code]);
    return rows[0] ? toTripLink(rows[0]) : null;
  }
  async getTripLinkForEvent(eventId: EventId): Promise<TripLink | null> {
    const { rows } = await this.#pool.query("select * from trip_links where event_id=$1", [eventId]);
    return rows[0] ? toTripLink(rows[0]) : null;
  }

  async saveGuests(guests: readonly Guest[]): Promise<void> {
    // One signing's rows land together or not at all; the guardian is first in the list, so the
    // minors' guardian_guest_id reference resolves inside the same transaction.
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      for (const g of guests) {
        await client.query(
          `insert into guests(id, event_id, reservation_id, name, email, phone, dob, is_minor,
             guardian_guest_id, guardian_relation, signed_at, waiver_template_id, signature_name,
             signed_ip, signed_user_agent, checked_in_at, checked_in_by, source, created_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
           on conflict (id) do nothing`,
          [
            g.id,
            g.eventId,
            g.reservationId ?? null,
            g.name,
            g.email ?? null,
            g.phone ?? null,
            g.dob ?? null,
            g.isMinor,
            g.guardianGuestId ?? null,
            g.guardianRelation ?? null,
            g.signedAt ?? null,
            g.waiverTemplateId ?? null,
            g.signatureName ?? null,
            g.signedIp ?? null,
            g.signedUserAgent ?? null,
            g.checkedIn?.at ?? null,
            g.checkedIn?.by ?? null,
            g.source,
            g.createdAt,
          ],
        );
      }
      await client.query("commit");
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }
  async listGuestsForEvent(eventId: EventId): Promise<Guest[]> {
    const { rows } = await this.#pool.query("select * from guests where event_id=$1", [eventId]);
    return rows.map(toGuest);
  }
  async listGuestsForReservation(reservationId: ReservationId): Promise<Guest[]> {
    const { rows } = await this.#pool.query("select * from guests where reservation_id=$1", [
      reservationId,
    ]);
    return rows.map(toGuest);
  }
  async setGuestCheckIn(
    guestId: GuestId,
    checkIn: { at: string; by: CrewMemberId } | null,
  ): Promise<void> {
    // Only the two tick columns: a signature is never rewritten by a check-in.
    await this.#pool.query(
      "update guests set checked_in_at=$2, checked_in_by=$3 where id=$1",
      [guestId, checkIn?.at ?? null, checkIn?.by ?? null],
    );
  }
  async checkInGuestIfRoom(
    eventId: EventId,
    guestId: GuestId,
    checkIn: { at: string; by: CrewMemberId },
    limit: number,
  ): Promise<"ok" | "full" | "not_found"> {
    // The COI rule under concurrency (spec §4a): two mates tapping the last two names at once must
    // not both see room. The departure's row is locked first, so every tick on that departure takes
    // its turn — count, then write — and the second one counts the first.
    const client = await this.#pool.connect();
    try {
      await client.query("begin");
      const event = await client.query("select 1 from events where id=$1 for update", [eventId]);
      const found = await client.query("select checked_in_at from guests where id=$1 and event_id=$2", [
        guestId,
        eventId,
      ]);
      if ((event.rowCount ?? 0) === 0 || !found.rows[0]) {
        await client.query("rollback");
        return "not_found";
      }
      if (found.rows[0].checked_in_at !== null) {
        await client.query("rollback");
        return "ok"; // already aboard: the first tick stands
      }
      const aboard = await client.query(
        "select count(*)::int as n from guests where event_id=$1 and checked_in_at is not null",
        [eventId],
      );
      if (aboard.rows[0].n >= limit) {
        await client.query("rollback");
        return "full";
      }
      // Only the two tick columns: a signature is never rewritten by a check-in.
      await client.query("update guests set checked_in_at=$2, checked_in_by=$3 where id=$1", [
        guestId,
        checkIn.at,
        checkIn.by,
      ]);
      await client.query("commit");
      return "ok";
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }

  async setDepartureCount(eventId: EventId, count: DepartureCount): Promise<void> {
    // Only the three count columns. saveEvent names its columns and never touches these.
    await this.#pool.query(
      "update events set pax_counted=$2, counted_at=$3, counted_by=$4 where id=$1",
      [eventId, count.pax, count.countedAt, count.countedBy],
    );
  }
  async getDepartureCount(eventId: EventId): Promise<DepartureCount | null> {
    const { rows } = await this.#pool.query(
      "select pax_counted, counted_at, counted_by from events where id=$1",
      [eventId],
    );
    const r = rows[0];
    if (!r || r.pax_counted === null) return null;
    return {
      pax: r.pax_counted,
      countedAt: r.counted_at,
      countedBy: asId<"CrewMemberId">(r.counted_by),
    };
  }
  async listDeparturesCountedAboveCheckedIn(): Promise<CountedAboveCheckedIn[]> {
    // The comparison is in SQL so only the exceptions leave the database (18.8). A departure
    // nobody signed for has no guest rows: the left join counts it as zero checked in.
    const { rows } = await this.#pool.query(
      `select e.id, e.pax_counted, e.counted_at, e.counted_by, coalesce(t.n, 0)::int as checked_in
         from events e
         left join (
           select event_id, count(*) as n from guests where checked_in_at is not null group by event_id
         ) t on t.event_id = e.id
        where e.pax_counted is not null and e.pax_counted > coalesce(t.n, 0)
        order by e.date desc, e.time desc, e.id`,
    );
    return rows.map((r) => ({
      eventId: asId<"EventId">(r.id),
      count: { pax: r.pax_counted, countedAt: r.counted_at, countedBy: asId<"CrewMemberId">(r.counted_by) },
      checkedIn: r.checked_in,
    }));
  }

  // ── Reminder send records (Phase 18.7, migration 20261003185242) ───────────
  async claimWaiverReminder(reminder: WaiverReminder): Promise<boolean> {
    // The claim is the primary key: of two ticks inserting the same window, one gets the row and
    // `returning` tells it so; the other gets nothing and must not send.
    const { rowCount } = await this.#pool.query(
      `insert into waiver_reminders (reservation_id, trip_date, days_before, sent_at)
       values ($1,$2,$3,$4)
       on conflict do nothing
       returning reservation_id`,
      [reminder.reservationId, reminder.tripDate, reminder.daysBefore, reminder.sentAt],
    );
    return (rowCount ?? 0) > 0;
  }
  async releaseWaiverReminder(reservationId: ReservationId, tripDate: string, daysBefore: number): Promise<void> {
    await this.#pool.query(
      "delete from waiver_reminders where reservation_id=$1 and trip_date=$2 and days_before=$3",
      [reservationId, tripDate, daysBefore],
    );
  }
  async listWaiverRemindersForReservation(reservationId: ReservationId): Promise<WaiverReminder[]> {
    const { rows } = await this.#pool.query(
      "select * from waiver_reminders where reservation_id=$1 order by sent_at",
      [reservationId],
    );
    return rows.map((r) => ({
      reservationId: asId<"ReservationId">(r.reservation_id),
      tripDate: r.trip_date,
      daysBefore: r.days_before,
      sentAt: r.sent_at,
    }));
  }

  async getCheckInConfig(): Promise<CheckInConfig> {
    const { rows } = await this.#pool.query(
      "select key, value from app_settings where key like 'checkin.%'",
    );
    const kv = new Map<string, string>(rows.map((r) => [r.key, r.value]));
    // Decode the stored text only; what counts as valid is `normalizeCheckInConfig`'s, which the
    // in-memory adapter reads through too, so a bad value reads back the same from both.
    return normalizeCheckInConfig({
      ageOfMajority: kv.has("checkin.age_of_majority") ? Number(kv.get("checkin.age_of_majority")) : undefined,
      reminderDaysBefore: parseJsonSetting(kv.get("checkin.reminder_days_before")),
    });
  }
  async setCheckInConfig(patch: Partial<CheckInConfig>, at: string): Promise<void> {
    const entries: [string, string][] = [];
    if (patch.ageOfMajority !== undefined) entries.push(["checkin.age_of_majority", String(patch.ageOfMajority)]);
    if (patch.reminderDaysBefore !== undefined)
      entries.push(["checkin.reminder_days_before", JSON.stringify(patch.reminderDaysBefore)]);
    for (const [key, value] of entries) {
      await this.#pool.query(
        `insert into app_settings(key, value, updated_at) values ($1,$2,$3)
         on conflict (key) do update set value=excluded.value, updated_at=excluded.updated_at`,
        [key, value, at],
      );
    }
  }

  // ── Rate limiting (Phase 18.3a, migration 20260930150902, DEC-189) ─────────
  async incrementRateLimit(
    bucket: string,
    key: string,
    windowStart: string,
    expiresAt: string,
    now: string,
  ): Promise<number> {
    // The sweep is its own statement: it can never touch the current window's row (that row's
    // expires_at is in the future), so the upsert below needs no transaction around the pair.
    // It sweeps EVERY ended window, not just this key's, for the recovery throttle's reason — a
    // key that never returns would otherwise leave its row forever.
    await this.#pool.query("delete from rate_limit_hits where expires_at <= $1", [now]);
    // One atomic statement: simultaneous hits each get their own count (the concurrency test).
    const { rows } = await this.#pool.query(
      `insert into rate_limit_hits (bucket, key, window_start, expires_at, hits)
       values ($1,$2,$3,$4,1)
       on conflict (bucket, key, window_start) do update set hits = rate_limit_hits.hits + 1
       returning hits`,
      [bucket, key, windowStart, expiresAt],
    );
    return Number(rows[0].hits);
  }
  async recordRateLimitRefusal(r: RateLimitRefusal, now: string): Promise<void> {
    await this.#pool.query("delete from rate_limit_refusals where expires_at <= $1", [now]);
    // Only ever raises the counts and the last time, only ever lowers the first time — so a slow
    // request finishing after a newer one cannot write the log backwards.
    await this.#pool.query(
      `insert into rate_limit_refusals
         (bucket, key, window_start, hits, refused, first_refused_at, last_refused_at, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (bucket, key, window_start) do update set
         hits             = greatest(rate_limit_refusals.hits, excluded.hits),
         refused          = greatest(rate_limit_refusals.refused, excluded.refused),
         first_refused_at = least(rate_limit_refusals.first_refused_at, excluded.first_refused_at),
         last_refused_at  = greatest(rate_limit_refusals.last_refused_at, excluded.last_refused_at),
         expires_at       = greatest(rate_limit_refusals.expires_at, excluded.expires_at)`,
      [r.bucket, r.key, r.windowStart, r.hits, r.refused, r.firstRefusedAt, r.lastRefusedAt, r.expiresAt],
    );
  }
  async listRateLimitRefusals(): Promise<RateLimitRefusal[]> {
    const { rows } = await this.#pool.query(
      "select * from rate_limit_refusals order by window_start, key",
    );
    return rows.map((r) => ({
      bucket: r.bucket,
      key: r.key,
      windowStart: r.window_start,
      hits: Number(r.hits),
      refused: Number(r.refused),
      firstRefusedAt: r.first_refused_at,
      lastRefusedAt: r.last_refused_at,
      expiresAt: r.expires_at,
    }));
  }
}

const toTripLink = (r: any): TripLink => ({
  code: r.code,
  eventId: asId<"EventId">(r.event_id),
  createdAt: r.created_at,
});

const toWaiverTemplate = (r: any): WaiverTemplate => ({
  id: asId<"WaiverTemplateId">(r.id),
  version: r.version,
  body: r.body,
  effectiveFrom: r.effective_from,
  postedAt: r.posted_at,
  postedBy: r.posted_by,
});

const toGuest = (r: any): Guest => ({
  id: asId<"GuestId">(r.id),
  eventId: asId<"EventId">(r.event_id),
  ...(r.reservation_id ? { reservationId: asId<"ReservationId">(r.reservation_id) } : {}),
  name: r.name,
  ...opt("email", r.email),
  ...opt("phone", r.phone),
  ...opt("dob", r.dob),
  isMinor: r.is_minor,
  ...(r.guardian_guest_id ? { guardianGuestId: asId<"GuestId">(r.guardian_guest_id) } : {}),
  ...opt("guardianRelation", r.guardian_relation),
  ...opt("signedAt", r.signed_at),
  ...(r.waiver_template_id ? { waiverTemplateId: asId<"WaiverTemplateId">(r.waiver_template_id) } : {}),
  ...opt("signatureName", r.signature_name),
  ...opt("signedIp", r.signed_ip),
  ...opt("signedUserAgent", r.signed_user_agent),
  ...(r.checked_in_at
    ? { checkedIn: { at: r.checked_in_at, by: asId<"CrewMemberId">(r.checked_in_by) } }
    : {}),
  source: r.source,
  createdAt: r.created_at,
});

/** A JSON-valued setting, decoded; unparseable text reads as absent so the default applies.
 *  Whether the decoded value is VALID is `normalizeCheckInConfig`'s call, not this one's. */
function parseJsonSetting(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch (e) {
    logSwallowed("postgres:parseJsonSetting", e, "a checkin.* setting was unparseable JSON — its default applies");
    return undefined;
  }
}

/** `text` JSON array → string[]; anything unparseable reads as empty. */
function parseIdArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch (e) {
    // Reading as empty is the safe answer, and the caller says why: these columns are
    // written by us and can only be malformed by hand, so the safe failure is a banner
    // that under-claims. What is lost without this line is the difference between "this
    // shift genuinely had nobody added" and "the added list was corrupt" — identical to
    // every caller, and the second one means a crew member's change notice named fewer
    // people than actually moved.
    logSwallowed(
      "postgres:parseIdArray",
      e,
      "a shift_changes added/removed list was unparseable and read as empty — the change banner under-claims",
    );
    return [];
  }
}
