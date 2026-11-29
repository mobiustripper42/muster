/**
 * Booking confirmation emit (11.4, DEC-122) — email + SMS to the customer, each
 * carrying the "manage my booking" capability URL, on a fresh booking.
 *
 * The URL is now `<base>/b/<code>` against a stored code the CALLER ensured (#741, DEC-154),
 * not a token this module derives. That is why `bookingCode` is a parameter rather than a
 * secret in `deps`: minting touches the repository, and this module stays a pure composer of
 * copy over injected channels.
 *
 * Two properties the webhook depends on:
 *  - **Best-effort, never throws.** A confirmation send failure must not 500 the
 *    Stripe webhook (a 500 → Stripe retries → the booking is re-processed). Each
 *    channel is tried independently and its failure is swallowed *and surfaced*
 *    via `onFailure` — NOT dropped silently, and NOT escalated to the urgent
 *    `alertPaidButUnbooked` money path (this is "resend when convenient", a
 *    different severity: the booking succeeded, only the notice failed).
 *  - **Send to whichever channels exist.** A booking may be email-only or
 *    phone-only; each side fires iff both the contact field and the channel are
 *    present. Missing both ⇒ nothing to do.
 *
 * The confirmation SMS is TRANSACTIONAL (the customer just paid), not marketing —
 * it does NOT route through the crew `SmsConsent` gate.
 *
 * Copy here is deliberately rough; polish + the manage page are P12.
 */

import type { Reservation } from "../domain/entities.js";
import type { ChannelPort } from "../ports/channel.js";
import { tripLinkUrl } from "../checkin/trip-link.js";
import { bookingUrl } from "./booking-code.js";
import { hasFlex } from "./booking-invoice.js";
import { cancellationTermsShort } from "./refund-terms.js";
import { tryChannel, type ResendResult } from "./resend-booking-link.js";

export interface ConfirmationDeps {
  /** Email channel, when configured (Resend). Absent ⇒ no email side. */
  email?: ChannelPort;
  /** SMS channel, when configured (Twilio). Absent ⇒ no SMS side. */
  sms?: ChannelPort;
  /** Trusted public origin for the link (APP_BASE_URL at the edge). */
  linkBase: string;
  /**
   * Low-severity observer for a failed send — a durable log / admin notice so the
   * operator can resend, distinct from the urgent refund alert. Optional; a
   * missing observer means the failure is only swallowed (test convenience).
   */
  onFailure?: (detail: string) => void;
}

/** The confirmation body — the manage URL inline, so BOTH email (which sends the
 *  body verbatim) and SMS (receipt kind, body verbatim) carry the link without a
 *  separate `link` field that only SMS would append.
 *
 *  **Every character here must stay inside GSM-7.** The body ships verbatim as SMS, and a
 *  single character outside that alphabet re-encodes the WHOLE message as UCS-2 — 67 chars
 *  per concatenated segment instead of 153, better than doubling the segment count and the
 *  cost of every confirmation sent. The sign-off used an em dash and did exactly that until
 *  #619. Curly quotes, en/em dashes, and ellipsis characters are the usual offenders; a
 *  plain ASCII hyphen and straight quotes are safe. (A customer's own name can still force
 *  UCS-2 — that one is not ours to control.) */
export function bookingConfirmationBody(
  reservation: Reservation,
  manageUrl: string,
  signUrl?: string | null,
): string {
  const who = reservation.customerName?.trim() || "there";
  // 18.10: the booker signs first, then the signing page's success screen offers the link for the
  // group (`check-in-and-waivers.md` §7). The trip link, not the party page — this is for signing.
  const waiver = signUrl
    ? `Everyone aboard signs a waiver before the trip. Sign yours, then send the link to your group: ${signUrl}\n\n`
    : "";
  return (
    `Hi ${who}, your Muster booking is confirmed for a party of ${reservation.partySize}.\n\n` +
    `${cancellationTermsShort(hasFlex(reservation.invoice))}\n\n` +
    waiver +
    `Manage your booking: ${manageUrl}\n\n` +
    `- Muster`
  );
}

/**
 * Email + SMS the customer their confirmation. Best-effort per channel; never
 * throws, and reports what happened to each message (issue #1239) — see `confirmationTold`.
 * **The caller decides whether to call it, and must gate on
 * `Reservation.confirmationSentAt`** — not on a fresh `booked` outcome (15.3, issue #971,
 * DEC-169). This function has no memory of its own and never did; the old instruction to gate on
 * the outcome was what made a post-commit failure lose the confirmation permanently, because a
 * Stripe redelivery resolves to `already` and that gate was then false forever.
 *
 * The old text credited DEC-122, which was retired on 2026-08-26 with every ruling adjudicated
 * dead. The live authority is §2.8.6.
 */
export async function sendBookingConfirmation(
  deps: ConfirmationDeps,
  reservation: Reservation,
  bookingCode: string,
  /** The departure's trip-link code (18.10), or null/absent for no waiver line. */
  tripCode?: string | null,
): Promise<ResendResult> {
  const url = bookingUrl(deps.linkBase, bookingCode);
  const body = bookingConfirmationBody(
    reservation,
    url,
    tripCode ? tripLinkUrl(deps.linkBase, tripCode) : null,
  );

  // Each message goes through `tryChannel`, the email first and then the SMS, so a failure is
  // reported in the same four words the Resend button uses and `onFailure` is told in its own
  // words ("email confirmation to reservation …"). It never throws.
  const ctx = { body, what: "confirmation", onFailure: deps.onFailure, reservation };
  const email = await tryChannel(deps.email, reservation.email, "email", ctx);
  const sms = await tryChannel(deps.sms, reservation.phone, "SMS", ctx);
  return { email, sms };
}

/**
 * Whether the customer counts as told (issue #1239): at least one message was accepted by the
 * email or text provider. A message that was only logged (DEC-170) or refused is not a send, and
 * neither is a channel with nothing to try.
 */
export function confirmationTold(result: ResendResult): boolean {
  return result.email === "sent" || result.sms === "sent";
}
