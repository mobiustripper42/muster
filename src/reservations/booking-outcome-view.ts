/**
 * What `/book/success` tells the customer, decided from the confirm outcome (15.5).
 *
 * **The page used to say "You're booked!" unconditionally.** It called the confirm, discarded the
 * result, and rendered the same success card for every outcome — including `lost`, the residual
 * race where the hull went to a rival and the customer is being refunded. So the person who lost
 * the seat read "Payment received. Your crew will see you on the water", and some minutes later
 * got a text saying the opposite. The screen wins that argument, because it comes first and they
 * are looking at it.
 *
 * Found by staging the real race in the app. No unit test would have caught it, because the page
 * never asked the question this module answers.
 *
 * Pure and in core with the rest of the customer copy (`sold-out-notice.ts`), so the wording is
 * testable and so the page stays a renderer.
 */
import type { WebhookResult } from "./booking-webhook.js";
import { REFUND_TIMING_LINE } from "./refund-terms.js";

/** The sentence that ends the sold-out and not-booked cards: one sentence, one home. */
const NOTHING_TO_DO_LINE = "There is nothing you need to do.";

/** The outcome of a HANDLED result. `WebhookResult` is a union and `{ handled: false }` carries
 *  none, which is itself a "we do not know" and maps to `pending` below. */
export type BookingOutcome = Extract<WebhookResult, { handled: true }>["outcome"];

export type BookingOutcomeView =
  | { kind: "booked" }
  /** The residual race: they paid, the boat went to someone else, the money is coming back. */
  | { kind: "sold_out" }
  /** They paid and the booking could not be made — a cancelled booking, or one with no usable
   *  slot — and the office has been texted (issue #1279). Their money is not being refunded. */
  | { kind: "not_booked" }
  /**
   * We do not know yet. The confirm was skipped, the id was absent or unresolvable, or Stripe is
   * unconfigured — all cases where the webhook is still coming and the booking is probably fine.
   * Deliberately NOT `sold_out`: telling a booked customer they lost their seat is the worse of
   * the two errors. Nor `booked`: the honest reading of silence is "not confirmed yet", and the page
   * draws its own pending card (`PENDING_VIEW_COPY`), never "You're booked!".
   */
  | { kind: "pending" };

/**
 * Map a confirm result to what the customer is shown. `undefined` means the confirm never ran.
 *
 * `already` is `booked` — a redelivered webhook or a page reload on a real booking.
 * `ignored` and `unconfirmable` are `pending`, not failure: the first is a metadata-less intent
 * (DEC-134's guard) and the second is a row we could not resolve *yet*, and in both cases a real
 * customer may be holding a real booking that the webhook is about to confirm.
 */
export function bookingOutcomeView(outcome: BookingOutcome | undefined): BookingOutcomeView {
  if (outcome === "lost") return { kind: "sold_out" };
  if (outcome === "unbookable") return { kind: "not_booked" };
  if (outcome === "booked" || outcome === "already") return { kind: "booked" };
  return { kind: "pending" };
}

/**
 * The sold-out card. It says they were charged and that the full amount is coming back, and no
 * more: this page never refunds or texts — the webhook does, later (`confirm-booking.ts`) — so it
 * cannot say the refund has happened or that a text was sent. The sentence is a promise, not a
 * report. The money really did move, and a screen claiming otherwise is contradicted by their own
 * statement for days.
 *
 * No amount here, for the same reason as the SMS — the point is that all of it is coming back
 * (`docs/SPEC.md` §2.8.7). `bold` is the first sentence of the body, `rest` the second part.
 */
export const SOLD_OUT_VIEW_COPY = {
  heading: "That departure just sold out",
  lead: "Someone else completed payment for the last seats while yours was going through.",
  bold: "Your card was charged, and you’ll get the full amount back.",
  rest: `${REFUND_TIMING_LINE} ${NOTHING_TO_DO_LINE}`,
  action: "Find another trip",
} as const;

/**
 * The not-booked card (issue #1279 AC9): the payment went through and the booking could not be
 * confirmed, so the admins were texted and a person will put it right. Never the booked card — its
 * every word is false here. The body names the business, which core has only as the edge's
 * `TENANT_NAME`, so it is built from the name the page passes in; its first sentence is the bold one.
 */
export const NOT_BOOKED_VIEW_COPY = {
  heading: "We couldn’t book this trip",
  lead: "Your payment went through, but the booking could not be confirmed.",
  body: (tenantName: string) => ({
    bold: `Your card was charged, and ${tenantName} has been told.`,
    rest: `They’ll be in touch to put it right. ${NOTHING_TO_DO_LINE}`,
  }),
  action: "Find another trip",
} as const;

/** What `/book/success` draws for one card. `action` is the link under it; absent, no link. */
export interface OutcomeCardCopy {
  heading: string;
  lead: string;
  bold: string;
  rest: string;
  action?: string;
}

/**
 * The pending card: the page cannot confirm the payment yet — Stripe could not be read when it
 * loaded, the address carries no payment, or the payment has not succeeded. Never the booked card:
 * "You're booked! Payment received." is false here. It draws no link, because "Find another trip"
 * under a card for someone who is probably booked invites a second booking. The body names the
 * business, so it is built from the name the page passes in; its first sentence is the bold one.
 */
export const PENDING_VIEW_COPY = {
  heading: "We haven’t confirmed your payment yet",
  lead: "Your trip is booked once you get your booking link.",
  body: (tenantName: string) => ({
    bold: "Check your texts and email.",
    rest:
      "If your payment went through, your booking link usually arrives within a few minutes. " +
      `If it hasn’t arrived by then, contact ${tenantName} before you pay again.`,
  }),
} as const;

/**
 * Which card `/book/success` draws. `null` means the booked card, which the page keeps for itself;
 * the other three kinds are each their own constant's fields, built here and nowhere else.
 */
export function outcomeCard(view: BookingOutcomeView, tenantName: string): OutcomeCardCopy | null {
  switch (view.kind) {
    case "booked":
      return null;
    case "sold_out":
      return {
        heading: SOLD_OUT_VIEW_COPY.heading,
        lead: SOLD_OUT_VIEW_COPY.lead,
        bold: SOLD_OUT_VIEW_COPY.bold,
        rest: SOLD_OUT_VIEW_COPY.rest,
        action: SOLD_OUT_VIEW_COPY.action,
      };
    case "not_booked":
      return {
        heading: NOT_BOOKED_VIEW_COPY.heading,
        lead: NOT_BOOKED_VIEW_COPY.lead,
        ...NOT_BOOKED_VIEW_COPY.body(tenantName),
        action: NOT_BOOKED_VIEW_COPY.action,
      };
    case "pending":
      return {
        heading: PENDING_VIEW_COPY.heading,
        lead: PENDING_VIEW_COPY.lead,
        ...PENDING_VIEW_COPY.body(tenantName),
      };
  }
}
