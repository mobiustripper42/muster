/**
 * The booking write (SPEC §2.8.6, DEC-109/125) — the correctness hinge for Muster-native
 * reservations. `confirmReservation(paymentId)` finds the `pending` row checkout wrote before
 * Stripe (14.4), then **flips that row to `booked`** under the hull-day lock: the row's id, its
 * frozen money and both durations are the booking's for life. The Event is materialized at
 * confirm; before that there is nothing to point at (§2.8.2).
 *
 * **One write path, and it is a flip, not an insert.** The 11.3 `writeBooking` (row-locking a
 * seeded Event) was retired at #693; the 12.5 `writeSlotBooking` (building a booking from Stripe
 * metadata and inserting a fresh row) was retired at 14.5 (issue #916). A second way to write a
 * booking is a second place every future money rule has to land, and the path nothing exercises
 * is the one that quietly misses the next guard. Now the row checkout already wrote is the only
 * thing that becomes a booking.
 *
 * **Provider-agnostic.** Idempotency is the payment-intent id recorded on the row: a redelivered
 * webhook finds the row already `booked` and resolves `already`. The reservation id is no longer
 * derived from the payment id (that derivation, `sha256(idempotencyKey)`, went with the insert),
 * so two payment ids can resolve to one reservation — which is what §2.8.7's late-success rows
 * need (audit §Criterion 12, Phase 15.2). Nothing here imports Stripe.
 */
import type { Event, Reservation } from "../domain/entities.js";
import type { ReservationId } from "../domain/ids.js";
import type { Repository } from "../ports/repository.js";
import { eventIdForSlot } from "./availability.js";
import { hasBalance } from "./booking-invoice.js";
import { pendingLiveSince } from "./pending.js";
import { resolveCustomerId } from "../customers/resolve.js";


export type ConfirmResult =
  /**
   * `soldBy` is read off the row BEFORE the flip (16.1). The flip turns an operator's `admin` row
   * into `muster` — once paid it is an ordinary booking — so the returned `reservation` can no
   * longer say who sold it, and the trail's `booked` row is the permanent record of that.
   */
  | { outcome: "booked"; reservation: Reservation; soldBy: "admin" | "customer" }
  | { outcome: "already"; reservation: Reservation }
  // `lost` carries the row, and can: the hull went to a rival, but OUR row was read at the top of
  // `confirmPendingRow` and is still `pending` — the CAS touched somebody else's. The residual-race
  // compensation needs the customer's name, phone and email, and after 15.7 the charge carries
  // none of them. This is the only place they exist.
  | { outcome: "lost"; reservation: Reservation }
  // The row cannot be flipped, for three different reasons that must NOT be conflated — the
  // caller alerts on two of them and stays silent on the third.
  //
  //   `no_row`       nothing carries this payment intent id. Not one of our bookings: a booking
  //                  payment always has a row, so this is the bare PaymentIntent under a hosted
  //                  session, or somebody else's charge entirely. Acked, silent.
  //   `not_pending`  the row is there and is cancelled — a payment must never resurrect it.
  //   `unusable_row` the row is there and pending but is missing its slot or its invoice, which
  //                  the checkout always writes together. That is a WRITE BUG, and it used to be
  //                  folded into `no_row` — so 15.6's new silence would have swallowed it, money
  //                  moved and nobody told, while `/book/success` said "You're booked!"
  //                  (`/security-review`). Unreachable today; loud if it ever happens.
  //   `not_comp`     the comp confirm only (DEC-194): the row is pending but is not an operator's
  //                  booking with $0 due and no payment started. It is the payment's to confirm.
  | { outcome: "unconfirmable"; reason: "no_row" | "unusable_row" | "not_comp" }
  // `not_pending` carries the cancelled row (issue #1279): the admin text names its customer.
  | { outcome: "unconfirmable"; reason: "not_pending"; reservation: Reservation };

/**
 * Confirm the pending row that carries `paymentIntentId` (§2.8.6). Idempotent: a second run over
 * an already-`booked` row resolves `already`. `now` is injected (house style) for a deterministic
 * `updatedAt`.
 *
 * **The Event is built entirely from the ROW (15.6).** Slot, capacity from the vessel COI, trip
 * time frozen at checkout, and — as of this task — the price and extras from the row's frozen
 * `invoice`. `price` used to arrive from the succeeded intent's Stripe metadata, which DEC-164
 * and SPEC 2.8's negative list both forbid: "No booking assembled from data Stripe hands back."
 *
 * The parameter that carried those numbers is gone rather than merely unread, so there is no
 * longer a shape through which a Stripe number could reach this write. A payment intent id is
 * all a confirm is told.
 */
export async function confirmPendingRow(
  repo: Repository,
  paymentIntentId: string,
  now: () => string,
  paymentMethodId?: string,
): Promise<ConfirmResult> {
  const row = await repo.getReservationByPaymentIntentId(paymentIntentId);
  if (!row) return { outcome: "unconfirmable", reason: "no_row" };
  // A booking's balance intent is on its row too (issue #1254), and is not a deposit to confirm: the
  // success page's `?payment_intent=` could otherwise write a booking payment for it. Not ours to
  // book, so it reads as no row.
  if (row.balancePaymentIntentId === paymentIntentId) return { outcome: "unconfirmable", reason: "no_row" };
  // Already flipped — a redelivered webhook, or the success page after the webhook. The intent
  // id on the booked row is the idempotency key now that the reservation id is not derived.
  if (row.status === "booked") return { outcome: "already", reservation: row };
  if (row.status !== "pending") return { outcome: "unconfirmable", reason: "not_pending", reservation: row };
  return flipPendingRow(repo, row, now, paymentMethodId);
}

/**
 * Confirm an operator's comp by its reservation id (16.5, DEC-194, §2.8.6). A booking discounted to
 * $0 is never paid, so it has no payment intent id for {@link confirmPendingRow} to find it by.
 *
 * **Only the lookup is second; the flip is the same one.** Everything after finding the row is
 * {@link flipPendingRow}, shared code rather than a copy, so a future guard on the flip covers both.
 * Idempotent the same way: a row already `booked` resolves `already`.
 *
 * Refuses anything that is not a comp: a row with money due, a customer's checkout row, or one a
 * payment was already started on — that intent could still be paid, and booking the row out from
 * under it would take money for a trip recorded as free.
 */
export async function confirmCompedRow(
  repo: Repository,
  reservationId: ReservationId,
  now: () => string,
): Promise<ConfirmResult> {
  const row = await repo.getReservation(reservationId);
  if (!row) return { outcome: "unconfirmable", reason: "no_row" };
  if (row.status === "booked") return { outcome: "already", reservation: row };
  if (row.status !== "pending") return { outcome: "unconfirmable", reason: "not_pending", reservation: row };
  const isComp =
    row.source === "admin" &&
    row.invoice?.amountDueNowCents === 0 &&
    (row.paymentIntentIds ?? []).length === 0;
  if (!isComp) return { outcome: "unconfirmable", reason: "not_comp" };
  return flipPendingRow(repo, row, now);
}

/** Flip a `pending` row already found and proven pending — the one write path, shared by both
 *  lookups above. */
async function flipPendingRow(
  repo: Repository,
  row: Reservation,
  now: () => string,
  paymentMethodId?: string,
): Promise<ConfirmResult> {

  if (
    row.vesselId === undefined ||
    row.date === undefined ||
    row.time === undefined ||
    row.invoice === undefined
  ) {
    // A pending row names its slot and carries its frozen invoice (14.4, DEC-164). One without
    // either is a write bug, not a state — refuse it rather than materialize an Event at
    // `undefined` or a booking at no price.
    //
    // Its OWN reason, not `no_row`: since 15.6 that one is acked in silence, and a write bug is
    // the opposite of silent. Money moved, the row exists, and nobody would have been told.
    return { outcome: "unconfirmable", reason: "unusable_row" };
  }

  const vessel = await repo.getVessel(row.vesselId);
  const eventId = eventIdForSlot(row.vesselId, row.date, row.time);
  const durationMinutes = row.tripMinutes;
  const holdMinutes = row.holdMinutes;
  const candidateEvent: Event = {
    id: eventId,
    vesselId: row.vesselId,
    date: row.date,
    time: row.time,
    // The whole-boat COI cap is the party ceiling (DEC-108/109); fall back to the party size
    // only if the vessel row is missing (config error, not a race).
    capacity: vessel?.coiMaxPax ?? row.partySize,
    status: "scheduled",
    source: "muster",
    // The fare the customer was quoted, off the row's own frozen invoice (15.6, DEC-164).
    price: row.invoice.fareCents,
    // Trip time FROZEN off the row (DEC-161) — read from the offering when checkout STARTED,
    // which is the moment the customer's quote was fixed; a mid-checkout edit must not change
    // how long the trip that already ran was. Downstream this sets the shift's end.
    ...(durationMinutes !== undefined ? { durationMinutes } : {}),
    // Hold minutes FROZEN off the row too (DEC-161, issue #1238): the booked trip holds its boat for
    // the same minutes it held it at the card form, so the next departure cannot be sold into the
    // turnaround. Beside the trip time, never in place of it.
    ...(holdMinutes !== undefined ? { holdMinutes } : {}),
  };

  // Resolve/create the customer at confirm (§2.8.6 step 4) — get-or-create by canonical phone,
  // the DEC-132 race settled by the database.
  const customerId = await resolveCustomerId(
    repo,
    { customerName: row.customerName, phone: row.phone, email: row.email },
    now,
  );

  const patch = {
    updatedAt: now(),
    ...(customerId !== undefined ? { customerId } : {}),
    // Extras off the invoice too — the deposit-mode balance deriver collects them, so the number
    // has to be the one the customer was quoted rather than one Stripe echoed back.
    extrasCents: row.invoice.extrasCents,
    // The card the deposit was paid with, for the balance to be charged to later (issue #1250). Only
    // a booking that has a balance keeps one: a pay-in-full intent saved nothing to charge again.
    ...(paymentMethodId !== undefined && hasBalance(row.invoice) ? { stripePaymentMethodId: paymentMethodId } : {}),
  };

  const res = await repo.bookPendingIfHullFree(
    row.id,
    candidateEvent,
    patch,
    pendingLiveSince(now()),
  );
  // Nothing to release: the flip turned the row that occupied this hull into the booking that
  // occupies it, so there is no second occupancy record to clean up. Until 14.7 there was — a
  // `checkout_holds` row that had to be deleted here or the boat stayed parked for the rest of
  // the window.
  if (res.result === "won") {
    return {
      outcome: "booked",
      reservation: res.reservation,
      soldBy: row.source === "admin" ? "admin" : "customer",
    };
  }
  if (res.result === "already") return { outcome: "already", reservation: res.reservation };
  return { outcome: "lost", reservation: row };
}

/** The fields a confirm sets on the pending row as it flips it. Everything else was frozen at
 *  checkout (14.4) and is left exactly as the row carries it. */
export type ConfirmPatch = {
  updatedAt: string;
  customerId?: Reservation["customerId"];
  extrasCents?: number;
  /** The card a deposit was paid with (issue #1250). */
  stripePaymentMethodId?: string;
};
