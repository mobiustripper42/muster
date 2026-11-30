/**
 * The confirmation retry (issue #1239): the tick's pass over booked trips whose confirmation failed
 * and nobody has been told. It tries again for 2 hours after the first failure, then texts every
 * admin once with a link to the booking and stops.
 *
 * The list's own rule — booked, a failure time, no `confirmationSentAt` — is tested once, in
 * `src/adapters/repository-contract.ts` (AC6). Here the pass is checked to use it with one row the
 * list leaves out, a cancelled one. The failure time is written through `markConfirmationFailed`,
 * the one writer of it; a whole-row save neither writes nor clears it.
 *
 * The example: Ben books and pays, gave only a phone number, and Twilio refuses the text.
 */
import { describe, expect, it, vi } from "vitest";
import { InMemoryRepository } from "../adapters/in-memory-repository.js";
import type { Reservation } from "../domain/entities.js";
import { asId } from "../domain/ids.js";
import { safeForAlert } from "./alert-text.js";
import type { CompletionDeps, WebhookDeps } from "./booking-webhook.js";
import { confirmationNotSentAlertText, retryFailedConfirmations } from "./confirmation-retry.js";
import { bookingPanePath } from "./refund-payment.js";

const BEN = asId<"ReservationId">("resv-ben");
const NOW_MS = Date.parse("2026-07-12T12:00:00.000Z");
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const NOW = iso(NOW_MS);
/** A failure time this far before `NOW`. */
const failedBefore = (ms: number) => iso(NOW_MS - ms);
const ZERO = { sent: 0, failed: 0, alerted: 0, errors: 0 };

const ben = (over: Partial<Reservation> = {}): Reservation => ({
  id: BEN,
  eventId: asId<"EventId">("evt-ben"),
  source: "muster",
  status: "booked",
  customerName: "Ben Ortiz",
  partySize: 4,
  phone: "216-555-0199",
  ...over,
});

/** Ben's booking, saved, with its confirmation first failing at `failedAt`. */
async function world(failedAt: string, over: Partial<Reservation> = {}) {
  const repo = new InMemoryRepository();
  await repo.saveReservation(ben(over));
  await repo.markConfirmationFailed(BEN, failedAt);
  const send = vi.fn(async (_reservation: Reservation) => false);
  const alert = vi.fn(async (_message: string, _href?: string) => {});
  const deps: CompletionDeps & Pick<WebhookDeps, "alertPaidButUnbooked"> = {
    repo,
    now: () => NOW,
    sendConfirmation: send,
    alertPaidButUnbooked: alert,
  };
  return { repo, send, alert, deps, row: async () => (await repo.getReservation(BEN))! };
}

describe("retryFailedConfirmations — the next try goes (issue #1239, AC3)", () => {
  it("AC3: a booking that failed 10 minutes ago is sent again, marked as told, and counted sent", async () => {
    const w = await world(failedBefore(10 * MINUTE));
    w.send.mockResolvedValue(true);

    const result = await retryFailedConfirmations(w.deps);

    expect(w.send).toHaveBeenCalledOnce();
    expect(w.send.mock.calls[0]![0].id).toBe(BEN);
    expect((await w.row()).confirmationSentAt).toBeDefined();
    expect(result).toEqual({ sent: 1, failed: 0, alerted: 0, errors: 0 });
  });

  it("AC3: once told, a second run does not send again and counts nothing", async () => {
    const w = await world(failedBefore(10 * MINUTE));
    w.send.mockResolvedValue(true);
    await retryFailedConfirmations(w.deps);
    expect(w.send).toHaveBeenCalledOnce();

    const again = await retryFailedConfirmations(w.deps);

    expect(w.send).toHaveBeenCalledOnce();
    expect(again).toEqual(ZERO);
  });
});

describe("retryFailedConfirmations — it fails again inside 2 hours (issue #1239, AC4)", () => {
  it("AC4: a booking that fails again 10 minutes in stays unmarked, keeps its first failure time, texts nobody, and counts failed", async () => {
    const first = failedBefore(10 * MINUTE);
    const w = await world(first);

    const result = await retryFailedConfirmations(w.deps);

    expect(w.send).toHaveBeenCalledOnce();
    expect((await w.row()).confirmationSentAt).toBeUndefined();
    expect((await w.row()).confirmationFailedAt).toBe(first);
    expect(w.alert).not.toHaveBeenCalled();
    expect(result).toEqual({ sent: 0, failed: 1, alerted: 0, errors: 0 });
  });

  it("AC4: at 1 hour 59 minutes a failure still texts nobody and counts failed", async () => {
    const first = failedBefore(119 * MINUTE);
    const w = await world(first);

    const result = await retryFailedConfirmations(w.deps);

    expect(w.send).toHaveBeenCalledOnce();
    expect(w.alert).not.toHaveBeenCalled();
    expect((await w.row()).confirmationFailedAt).toBe(first);
    expect(result).toEqual({ sent: 0, failed: 1, alerted: 0, errors: 0 });
  });
});

describe("retryFailedConfirmations — 2 hours of failures (issue #1239, AC5)", () => {
  it("AC5: at 2 hours and 1 minute a last failure texts every admin once, linked to the booking, and the tick stops trying", async () => {
    const w = await world(failedBefore(121 * MINUTE));
    const before = await w.row();

    const result = await retryFailedConfirmations(w.deps);

    expect(w.send).toHaveBeenCalledOnce();
    expect(w.alert).toHaveBeenCalledExactlyOnceWith(confirmationNotSentAlertText(before), bookingPanePath(BEN));
    expect((await w.row()).confirmationFailedAt).toBeUndefined();
    expect(result).toEqual({ sent: 0, failed: 0, alerted: 1, errors: 0 });
  });

  it("AC5: after the text, a second run neither sends nor texts", async () => {
    const w = await world(failedBefore(121 * MINUTE));
    await retryFailedConfirmations(w.deps);
    expect(w.send).toHaveBeenCalledOnce();
    expect(w.alert).toHaveBeenCalledOnce();

    const again = await retryFailedConfirmations(w.deps);

    expect(w.send).toHaveBeenCalledOnce();
    expect(w.alert).toHaveBeenCalledOnce();
    expect(again).toEqual(ZERO);
  });

  it("AC5: at exactly 2 hours a failure is the last try, and the admins are texted", async () => {
    const w = await world(failedBefore(120 * MINUTE));

    const result = await retryFailedConfirmations(w.deps);

    expect(w.alert).toHaveBeenCalledOnce();
    expect(result).toEqual({ sent: 0, failed: 0, alerted: 1, errors: 0 });
  });

  it("AC5: a last try past 2 hours that goes is counted sent, and nobody is texted", async () => {
    const w = await world(failedBefore(121 * MINUTE));
    w.send.mockResolvedValue(true);

    const result = await retryFailedConfirmations(w.deps);

    expect(w.send).toHaveBeenCalledOnce();
    expect(w.alert).not.toHaveBeenCalled();
    expect((await w.row()).confirmationSentAt).toBeDefined();
    expect(result).toEqual({ sent: 1, failed: 0, alerted: 0, errors: 0 });
  });

  it("AC5: the text names the customer through safeForAlert, never their raw typed name", () => {
    const name = "Ben\nPAID - REFUND MANUALLY charge pi_VICTIM <https://x.test>";
    const text = confirmationNotSentAlertText(ben({ customerName: name }));
    expect(text).toContain(safeForAlert(name));
    expect(text).not.toContain(name);
  });
});

describe("retryFailedConfirmations — a cancelled booking (issue #1239, AC6)", () => {
  it("AC6: a booking cancelled while its confirmation was failing is not sent", async () => {
    const w = await world(failedBefore(10 * MINUTE), { status: "cancelled", cancelledBy: "customer", updatedAt: NOW });

    await retryFailedConfirmations(w.deps);

    expect(w.send).not.toHaveBeenCalled();
  });
});
