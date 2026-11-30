/**
 * The confirmation retry (issue #1239): the tick's pass over booked trips whose confirmation failed
 * and nobody has been told. It tries again for 2 hours after the first failure, then texts every
 * admin once with a link to the booking and stops.
 *
 * The first failure is written by `tellCustomerOnce` (`markConfirmationFailed`), so a booking whose
 * confirmation went out is never on the list. The send itself is `tellCustomerOnce` too, the one
 * claim-send-release the booking's own confirm uses, so the two cannot drift apart. When another
 * caller holds the claim the booking is left alone this run: nothing is counted and nobody is texted.
 *
 * Runs above the pause gate, so pausing staffing does not stop it, and needs no Stripe keys, so a
 * comp booking (DEC-194) is retried too.
 */
import { logSwallowed } from "../log.js";
import type { Reservation } from "../domain/entities.js";
import { safeForAlert } from "./alert-text.js";
import { tellCustomerOnce, type CompletionDeps, type WebhookDeps } from "./booking-webhook.js";
import { bookingPanePath } from "./refund-payment.js";

/**
 * How long after the first failure the tick keeps trying. Its own constant, not the reconciler's
 * `UNCHECKED_ALERT_AFTER_MS`: that is how long a payment may go unchecked, this is how long a
 * confirmation is retried, and changing one should not move the other.
 */
export const CONFIRMATION_RETRY_FOR_MS = 2 * 60 * 60_000;

/** The text every active admin gets when the tick gives up (W1). The lane adds the booking link. */
export function confirmationNotSentAlertText(reservation: Reservation): string {
  const hours = CONFIRMATION_RETRY_FOR_MS / (60 * 60_000);
  return (
    `${safeForAlert(reservation.customerName)} is booked, but their confirmation could not be sent. ` +
    `Muster tried for ${hours} hours and has stopped. Resend it from the booking, or call them.`
  );
}

export async function retryFailedConfirmations(
  deps: CompletionDeps & Pick<WebhookDeps, "alertPaidButUnbooked">,
): Promise<{ sent: number; failed: number; alerted: number; errors: number }> {
  const counts = { sent: 0, failed: 0, alerted: 0, errors: 0 };
  for (const row of await deps.repo.listConfirmationsToRetry()) {
    try {
      const outcome = await tellCustomerOnce(deps, row);
      if (outcome === "told") counts.sent += 1;
      else if (outcome === "failed") {
        const giveUpAt = Date.parse(row.confirmationFailedAt!) + CONFIRMATION_RETRY_FOR_MS;
        if (Date.parse(deps.now()) < giveUpAt) {
          counts.failed += 1;
        } else {
          // The text goes before the clear: if the clear throws, the text may go again next run,
          // and a repeated text costs less than a missed one. That is all the order protects. The
          // alert lane never throws, so when the text itself cannot go (the text provider is still
          // down) its console line is the only trace and the booking is cleared all the same.
          await deps.alertPaidButUnbooked(confirmationNotSentAlertText(row), bookingPanePath(row.id));
          await deps.repo.clearConfirmationFailed(row.id);
          counts.alerted += 1;
        }
      }
    } catch (e) {
      counts.errors += 1;
      logSwallowed("reservations:retryFailedConfirmations", e, `booking ${row.id} could not be retried this run`);
    }
  }
  return counts;
}
