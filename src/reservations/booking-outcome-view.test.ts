import { describe, expect, it } from "vitest";
import {
  bookingOutcomeView,
  NOT_BOOKED_VIEW_COPY,
  outcomeCard,
  PENDING_VIEW_COPY,
  SOLD_OUT_VIEW_COPY,
  type BookingOutcome,
} from "./booking-outcome-view.js";

/**
 * `/book/success` told the residual-race loser "You're booked!" (15.5). It called the confirm,
 * threw the result away, and rendered one card for every outcome. The customer who had just lost
 * the boat read "Payment received. Your crew will see you on the water" and got a text saying the
 * opposite a few minutes later.
 *
 * Found by staging the real race in the app, not by a test.
 */
describe("bookingOutcomeView", () => {
  it("a residual-race loss is NOT a booking", () => {
    expect(bookingOutcomeView("lost")).toEqual({ kind: "sold_out" });
  });

  it("issue #1279 AC9: a payment that could not be booked is not booked — never the booked card", () => {
    expect(bookingOutcomeView("unbookable")).toEqual({ kind: "not_booked" });
  });

  it("booked and already are both a booking", () => {
    // `already` is a redelivered webhook or a reloaded success page on a real sale.
    expect(bookingOutcomeView("booked")).toEqual({ kind: "booked" });
    expect(bookingOutcomeView("already")).toEqual({ kind: "booked" });
  });

  it("everything else reads as pending, never as sold out", () => {
    // The asymmetry is deliberate: telling a booked customer they lost their seat is worse than
    // telling a lost customer to wait, and the webhook is still coming in all of these cases.
    //
    // Exhaustive over the real outcome union rather than a hand-picked sample — `BookingOutcome`
    // is derived from `WebhookResult`, so a tenth outcome added to the webhook lands here and
    // must be classified deliberately. Typecheck already caught one invented name in this list.
    const rest: Exclude<BookingOutcome, "lost" | "booked" | "already">[] = [
      "refund_recorded",
      "ignored",
      "balance_paid",
      "dispute_recorded",
    ];
    expect(bookingOutcomeView(undefined)).toEqual({ kind: "pending" });
    for (const o of rest) expect(bookingOutcomeView(o)).toEqual({ kind: "pending" });
  });

});

/**
 * Issue #1242: which card the page after payment draws. A `pending` view used to fall through to the
 * booked card — "You're booked! Payment received." — on a page that had confirmed nothing.
 */
describe("outcomeCard", () => {
  const TENANT = "Harbor Test Charters";

  it("issue #1242 AC1: a payment the page cannot confirm yet gets the pending card, not the booked one", () => {
    const card = outcomeCard({ kind: "pending" }, TENANT);
    expect(card).not.toBeNull();
    // No `action` key: the pending card draws no link.
    expect(card).toEqual({
      heading: PENDING_VIEW_COPY.heading,
      lead: PENDING_VIEW_COPY.lead,
      ...PENDING_VIEW_COPY.body(TENANT),
    });
  });

  it("issue #1242 AC2: only a confirmed booking gets the booked card", () => {
    expect(outcomeCard({ kind: "booked" }, TENANT)).toBeNull();
  });

  it("issue #1242 AC2: the sold-out card is SOLD_OUT_VIEW_COPY's own fields", () => {
    const card = outcomeCard({ kind: "sold_out" }, TENANT);
    // The card has a body: `bold` and `rest` are the constant's strings, not two absent keys.
    expect(card).toEqual(expect.objectContaining({ bold: expect.any(String), rest: expect.any(String) }));
    expect(card).toEqual({
      heading: SOLD_OUT_VIEW_COPY.heading,
      lead: SOLD_OUT_VIEW_COPY.lead,
      bold: SOLD_OUT_VIEW_COPY.bold,
      rest: SOLD_OUT_VIEW_COPY.rest,
      action: SOLD_OUT_VIEW_COPY.action,
    });
  });

  it("issue #1242 AC2: the not-booked card is NOT_BOOKED_VIEW_COPY's fields with the business named", () => {
    expect(outcomeCard({ kind: "not_booked" }, TENANT)).toEqual({
      heading: NOT_BOOKED_VIEW_COPY.heading,
      lead: NOT_BOOKED_VIEW_COPY.lead,
      ...NOT_BOOKED_VIEW_COPY.body(TENANT),
      action: NOT_BOOKED_VIEW_COPY.action,
    });
  });

  it("issue #1242 AC2: the sold-out, not-booked and pending cards are three different cards", () => {
    const soldOut = outcomeCard({ kind: "sold_out" }, TENANT);
    const notBooked = outcomeCard({ kind: "not_booked" }, TENANT);
    const pending = outcomeCard({ kind: "pending" }, TENANT);
    for (const card of [soldOut, notBooked, pending]) expect(card).not.toBeNull();
    expect(soldOut).not.toEqual(notBooked);
    expect(soldOut).not.toEqual(pending);
    expect(notBooked).not.toEqual(pending);
  });
});
