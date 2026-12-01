/**
 * Live Stripe adapter for the PaymentPort (DEC-107) — lifted from the sibling `sailbook`
 * project (`src/lib/stripe.ts`, `api/webhooks/stripe/route.ts`) into strict TS behind the
 * port boundary. Hosted Checkout (card), raw PaymentIntents for the inline-Elements
 * checkout (12.5, DEC-134), signature-verified webhook, and a keyed-idempotent `refund`.
 * Two callers issue refunds: the ONE automatic case — the DEC-109 residual-race loser
 * (DEC-107 amended, 12.1b, DEC-182) — and the operator, from a booking's page in Muster
 * (`src/reservations/refund-payment.ts`, DEC-153). Neither needs the Stripe dashboard.
 *
 * Secrets come from env (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`), read at the route
 * and passed to the constructor — the adapter itself is env-agnostic + unit-constructable.
 */
import Stripe from "stripe";
import { logSwallowed } from "../log.js";
import { ALLOWED_PAYMENT_METHOD_TYPES } from "../reservations/payment-config.js";
import {
  PaymentIndeterminateError,
  PaymentSignatureError,
  type CancelReason,
  type CheckoutSession,
  type CreateCheckoutInput,
  type CreatePaymentIntentInput,
  type DisputeState,
  type PaymentEvent,
  type PaymentIntentState,
  type PaymentPort,
  type PaymentSucceeded,
  type ProviderRefund,
  type RefundInput,
  type WebhookEndpointInfo,
} from "../ports/payment.js";

/**
 * Every event type `parseEvent` has a branch for (15.16) — the set a registered endpoint must be
 * subscribed to, or the handler for the missing one never runs.
 *
 * **This list and the branches in `parseEvent` change together.** It lives in this file rather
 * than in the core module that consumes it for exactly that reason: adding a branch without
 * adding the string here is a discrepancy visible in one file, by anyone already looking at the
 * code they just changed. Across two files it is invisible.
 *
 * Ten, and the eight beyond the two a booking needs are not decoration — each has a handler in
 * `booking-webhook.ts`. An endpoint subscribed only to the booking pair would take payments
 * correctly and silently stop recording refunds and disputes.
 */
export const HANDLED_EVENT_TYPES = [
  "checkout.session.completed",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "payment_intent.processing",
  "payment_intent.canceled",
  // A refund that failed at the customer's bank (issue #1278). The operator enables it on the endpoint.
  "refund.failed",
] as const;

/**
 * Every NAMED member of a Stripe string enum, with the open-ended one removed.
 *
 * The SDK's string unions end in `OtherString` — `string & Record<never, never>`
 * (`shared.d.ts:160`) — which exists so a status Stripe invents next year does not break
 * consumers at the type level. It also means the union is **permanently open**, so the
 * `const x: never = status` exhaustiveness idiom stops compiling the moment it appears: in a
 * `default` branch `status` narrows to `OtherString`, not to `never`.
 *
 * This filter keeps the guarantee that idiom was for. `string extends 'won'` is false, so a
 * literal survives; `string extends string & Record<never, never>` is true, so the open member
 * maps to `never` and drops out. What remains is exactly the set Stripe has *named*, which is
 * the set a human can be expected to have an opinion about.
 */
type NamedOnly<T> = T extends string ? (string extends T ? never : T) : never;

/** Fails to compile unless `T` is `never`. The error names the offending literal. */
type AssertNever<T extends never> = T;

/**
 * Stripe's seven PaymentIntent statuses → the three states a retry can act on (15.8).
 *
 * **`requires_capture` is `settled`, not `reusable`, and that is the entry worth arguing about.**
 * Muster does not use manual capture today, so nothing should ever produce it — but if issue #1012
 * lands, an authorized-and-uncaptured intent is money already committed by the customer, and
 * handing it back to a retry to re-price would be the worst possible reading. Classified for the
 * world we might be in, not only the one we are in.
 *
 * `processing` is `settled` for the same reason: the payment is in flight and nobody may change
 * its amount underneath it.
 *
 * The same open-union treatment as the dispute map below — an unlisted NAMED status fails
 * typecheck, and anything else falls to `"unknown"` at runtime, which means mint fresh.
 */
type HandledIntentStatus =
  | "requires_payment_method"
  | "requires_confirmation"
  | "requires_action"
  | "processing"
  | "requires_capture"
  | "canceled"
  | "succeeded";

const INTENT_STATE: Readonly<Record<HandledIntentStatus, PaymentIntentState>> = {
  // Awaiting the customer. These are the ones a retry may raise and re-offer.
  requires_payment_method: "reusable",
  requires_confirmation: "reusable",
  requires_action: "reusable",
  // The money is committed or gone. Never re-price these.
  processing: "settled",
  requires_capture: "settled",
  succeeded: "settled",
  // Dead. Not reusable, and not an error either — mint a new one.
  canceled: "unknown",
};

type _AllNamedIntentStatusesHandled = AssertNever<
  Exclude<NamedOnly<Stripe.PaymentIntent.Status>, HandledIntentStatus>
>;

/** The dispute statuses this mapping handles by name. Paired with the switch below. */
type HandledDisputeStatus =
  | "warning_needs_response"
  | "warning_under_review"
  | "warning_closed"
  | "needs_response"
  | "under_review"
  | "won"
  | "prevented"
  | "lost";

/**
 * **The compile-time half of issue #723's guard, rebuilt for an open union.**
 *
 * If Stripe adds a named dispute status and the SDK bump brings it in, this line fails
 * `typecheck` with the new literal in the message — one file, at build time — instead of the
 * ledger quietly mis-stating whether money is in the account. That is the guarantee
 * `countsAsPaid` was wrongly assumed to have before #723.
 *
 * It replaced `const unreachable: never = status`, which did the same job until 22.6.x added
 * `OtherString` to the union and made it impossible. **The bump is what surfaced that**, which is
 * the tripwire in the constructor below earning its keep on its first outing: without the stated
 * `apiVersion` the upgrade would have been green, and this guard would have been silently
 * reduced to its runtime half.
 */
type _AllNamedDisputeStatusesHandled = AssertNever<
  Exclude<NamedOnly<Stripe.Dispute.Status>, HandledDisputeStatus>
>;

/**
 * **Proof that the line above bites**, and it is permanent rather than a one-off I ran once.
 *
 * `Hypothetical` is the union Stripe would ship if it added a status tomorrow: today's members,
 * the open member, and one new name. The assertion must reject it — so `@ts-expect-error` passes
 * only while the guard works, and the day it stops working TypeScript reports the directive as
 * unused and `typecheck` fails. A guard nobody has watched fire may be asserting nothing; this is
 * how it stays watched without deleting and restoring the real one to fake a failure.
 *
 * The open member is written out rather than imported: `OtherString` is internal to the SDK's
 * `shared.d.ts` and not re-exported through the `Stripe` namespace.
 */
type Hypothetical = HandledDisputeStatus | "warning_new_network_thing" | (string & Record<never, never>);
// @ts-expect-error — an unhandled NAMED status must fail this assertion
type _GuardBites = AssertNever<Exclude<NamedOnly<Hypothetical>, HandledDisputeStatus>>;

/**
 * Stripe's eight named dispute statuses → the four Muster's ledger can act on (issue #723).
 *
 * **A map rather than a switch, and the type annotation is the whole reason.**
 * `Record<HandledDisputeStatus, DisputeState>` is checked in both directions: omit a member and
 * it is a missing-property error, add one Stripe does not have and it is an excess-property
 * error. So this object IS the coverage — the list of statuses we handle and the handling of them
 * cannot be edited apart.
 *
 * That coupling is why the switch went. A switch plus a separate `HandledDisputeStatus` list let
 * the two drift: a future bump that failed `_AllNamedDisputeStatusesHandled` could be made green
 * by adding the new literal to the list alone, leaving no `case` for it and sending a real
 * chargeback silently to `unknown` (`@code-review`, and it reproduced this). The old
 * `const unreachable: never = status` never had that hole, because it keyed off the switch's own
 * narrowing — so replacing it with a hand-kept list was a downgrade until this map closed it.
 *
 * The `warning_*` family is a retrieval request: the card network is asking a question and no
 * funds have been withdrawn. Mapping those to `live` would zero out revenue on a booking that
 * was never actually charged back, which is a false alarm the operator would learn to ignore —
 * and the alarms here are the whole feature.
 */
const DISPUTE_STATE: Readonly<Record<HandledDisputeStatus, DisputeState>> = {
  warning_needs_response: "inquiry",
  warning_under_review: "inquiry",
  warning_closed: "inquiry",
  needs_response: "live",
  under_review: "live",
  won: "won",
  prevented: "won",
  lost: "lost",
};

/** The payment method a PaymentIntent names (issue #1250), as the field to spread into
 *  `PaymentSucceeded` — absent when the intent has none, rather than an empty string. Stripe sends
 *  the id; an expanded object is read for its id. */
function paymentMethodOf(pi: Stripe.PaymentIntent): { paymentMethodId?: string } {
  const pm = pi.payment_method;
  const id = typeof pm === "string" ? pm : pm?.id;
  return id ? { paymentMethodId: id } : {};
}

/** The decline codes that mean "the customer must approve this", not "the card failed" (issue #1254,
 *  `docs.stripe.com/declines/codes`). No later attempt is made after one. */
const NEEDS_APPROVAL_CODES: ReadonlySet<string> = new Set(["authentication_required", "authentication_not_handled"]);

/** A Stripe card error (a 402): `type` is `StripeCardError`, `decline_code` the issuer's reason. */
function isCardError(e: unknown): e is { type: string; code?: string; decline_code?: string } {
  return typeof e === "object" && e !== null && (e as { type?: unknown }).type === "StripeCardError";
}

function disputeState(status: Stripe.Dispute.Status): DisputeState {
  // **The RUN-time half, and the exhaustive switch alone did not have it.** The union is a claim
  // the pinned SDK makes at build time about a string that arrives over the wire months later:
  // Stripe adds a status, this deploy has not been bumped, and nothing matches. The old code
  // returned `undefined` — which is not a `DisputeState`, wrote nothing to the ledger, and fell
  // through to the alert branch announcing "DISPUTE OPENED".
  //
  // That is the defect issue #723 was filed for: a compile-time guarantee assumed to cover a
  // runtime path. `unknown` writes nothing, which is the right default for a state we cannot
  // interpret, and says so out loud.
  //
  // The lookup widens deliberately. `status` may be `OtherString` — a string Stripe invented
  // after this deploy — so the index signature has to admit a miss; the real key/value types stay
  // enforced on the literal above, where they are checkable.
  //
  // `Object.hasOwn` rather than a bare index, and it is not ceremony (`/security-review`). A plain
  // object literal inherits from `Object.prototype`, so `DISPUTE_STATE["__proto__"]` is an object
  // and `DISPUTE_STATE["toString"]` is a function — both truthy, so `?? "unknown"` would not fire
  // and a non-`DisputeState` would escape. Downstream that is not a crash but something worse:
  // `DISPUTE_LEDGER_WRITE[state]` misses, nothing is written, and the operator is texted the
  // generic "DISPUTE OPENED" instead of the line saying we got a status we cannot read. The
  // `switch` this replaced had no such hole, so without this guard the rewrite would have been a
  // quiet regression on the one path that exists to be loud.
  if (!Object.hasOwn(DISPUTE_STATE, status)) return "unknown";
  return (DISPUTE_STATE as Record<string, DisputeState>)[status] ?? "unknown";
}

/**
 * True for the library's `StripeConnectionError` and `StripeAPIError` — the provider gave no answer,
 * so a refund sent just now may or may not have moved — and for nothing else (issue #1278, AC9).
 *
 * A card error, an invalid request (a charge already refunded) and a rate limit are answers: the
 * provider read the request and refused it, so nothing moved. A rate limit is refused before the
 * request is acted on, so it is not "no answer" either.
 * https://docs.stripe.com/error-handling?lang=node
 */
export function isIndeterminateStripeError(e: unknown): boolean {
  return e instanceof Stripe.errors.StripeConnectionError || e instanceof Stripe.errors.StripeAPIError;
}

const REFUND_STATUSES: readonly ProviderRefund["status"][] = [
  "pending",
  "requires_action",
  "succeeded",
  "failed",
  "canceled",
];

/** A Stripe refund, normalized (issue #1278, AC12). A status Stripe has not named reads `pending`. */
export function toProviderRefund(refund: Stripe.Refund): ProviderRefund {
  const status = REFUND_STATUSES.find((s) => s === refund.status) ?? "pending";
  return {
    refundId: refund.id,
    amountCents: refund.amount,
    status,
    metadata: (refund.metadata ?? {}) as Record<string, string>,
  };
}

export class StripePaymentPort implements PaymentPort {
  readonly #stripe: Stripe;
  readonly #webhookSecret: string;

  constructor(secretKey: string, webhookSecret: string) {
    // **This literal and the `stripe` range in `package.json` change together, or not at all.**
    //
    // Omitting `apiVersion` does NOT mean "the account's default" — it means the version compiled
    // into whichever SDK is installed (`node_modules/stripe/esm/apiVersion.d.ts`), sent as the
    // `Stripe-Version` header on every request. So before this line, upgrading the library for an
    // unrelated reason — a security patch, say — silently moved the API version we talk to, with
    // no diff anywhere to point at as the cause.
    //
    // Stating it makes that upgrade FAIL TO BUILD. `apiVersion?: LatestApiVersion` is
    // `typeof ApiVersion` (`lib.d.ts:11,27`), a string-literal type, so a bump that moves the
    // SDK's constant cannot typecheck until someone edits this line — and to edit it they have to
    // read what changed between the two API versions. **That is the entire point: it is not a
    // test of Stripe, it is a note to whoever bumps the library that they cannot walk past.**
    //
    // No runtime test guards it, deliberately. After a bump the SDK's default equals this literal,
    // so `expect(ours).toBe(Stripe.API_VERSION)` is constant-vs-constant and stays green if the
    // argument below is deleted. The typechecker fires exactly when they diverge, which is the
    // only case that matters; a runtime assertion here would be coverage theatre.
    this.#stripe = new Stripe(secretKey, {
      typescript: true,
      apiVersion: "2026-08-26.dahlia",
    });
    this.#webhookSecret = webhookSecret;
  }

  async createCheckoutSession(input: CreateCheckoutInput): Promise<CheckoutSession> {
    // CRITICAL (DEC-134 double-write guard): NEVER set `payment_intent_data.metadata` here.
    // The metadata lives on the SESSION only, so the PaymentIntent underlying a hosted checkout
    // stays metadata-less — one charge, one booking write, never two.
    //
    // **What acks-and-ignores it changed in 15.6.** It used to be a `purpose` filter in the
    // `payment_intent.succeeded` handler, which could not survive a booking charge that sends no
    // metadata at all. The bare PI now falls through to the pending-row lookup, finds nothing,
    // and is acked there instead — a booking payment always has a row, so "no row" means this is
    // not one. Same outcome, different mechanism.
    const session = await this.#stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "payment",
      line_items: [
        {
          price_data: {
            currency: input.currency,
            product_data: { name: input.productName },
            unit_amount: input.amountCents,
          },
          quantity: 1,
        },
      ],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      metadata: input.metadata,
    });
    if (!session.url) throw new Error("Stripe checkout session returned no url");
    return { id: session.id, url: session.url };
  }

  async refund(input: RefundInput): Promise<{ refundId: string }> {
    // Keyed-idempotent (DEC-107 amended): Stripe dedupes on `idempotencyKey`, so a
    // re-delivered losing-session webhook re-calls with `refund_${sessionId}` and gets the
    // SAME refund back — never a second one. Omit `amount` for a full refund.
    let refund: Stripe.Refund;
    try {
      refund = await this.#stripe.refunds.create(
        {
          payment_intent: input.paymentIntentId,
          ...(input.amountCents !== undefined ? { amount: input.amountCents } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        },
        { idempotencyKey: input.idempotencyKey },
      );
    } catch (e) {
      // No answer is not "nothing moved" (issue #1278, AC9): the caller must not report it as a
      // refusal. Everything else is an answer the provider gave, and rethrows as it came.
      if (isIndeterminateStripeError(e)) {
        throw new PaymentIndeterminateError(e instanceof Error ? e.message : "no answer from Stripe", { cause: e });
      }
      throw e;
    }
    return { refundId: refund.id };
  }

  async listRefunds(paymentIntentId: string): Promise<ProviderRefund[]> {
    const refunds = await this.#stripe.refunds
      .list({ payment_intent: paymentIntentId, limit: 100 })
      .autoPagingToArray({ limit: 1000 });
    return refunds.map(toProviderRefund);
  }

  async createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<{ clientSecret: string; paymentIntentId: string }> {
    // The inline-Elements charge (12.5, DEC-134). Every intent allows cards alone, in code
    // (issue #1288, DEC-203): `allowed_payment_method_types` mirrors the deferred `Elements` mount
    // client-side (`elementsOptions`), and the Dashboard decides nothing. The metadata is the
    // caller's, passed through as given. The booking charge sends none (15.6): the
    // `payment_intent.succeeded` webhook books from the reservation the intent's id is recorded
    // against (`docs/SPEC.md §2.8.5`), not from anything on the intent.
    const intent = await this.#stripe.paymentIntents.create({
      amount: input.amountCents,
      currency: input.currency,
      metadata: input.metadata,
      allowed_payment_method_types: [...ALLOWED_PAYMENT_METHOD_TYPES],
      // #679. `description` is the only human-readable field on a raw PaymentIntent — hosted
      // Checkout gets a line item, this path does not. `receipt_email` is what makes Stripe
      // send the guest a receipt at all; in live mode it sends regardless of the account's
      // email settings, so passing it IS the decision to send one.
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.receiptEmail !== undefined ? { receipt_email: input.receiptEmail } : {}),
      // Only a deposit attempt (issue #1250): the customer the card is saved to, and the ask to keep
      // it — top-level, so the payment form offers only methods that can be charged again.
      ...(input.customerId !== undefined ? { customer: input.customerId } : {}),
      ...(input.setupFutureUsage !== undefined ? { setup_future_usage: input.setupFutureUsage } : {}),
    },
    // **The options argument, and 15.11 is inert without it.** The first cut of that task computed
    // the key, added it to the port type and threaded it here — and stopped, leaving this call with
    // a single argument. Every test stayed green because every test runs against `FakePaymentPort`,
    // which honoured the key; production dropped it silently. Caught by `/security-review`, not by
    // the suite, and `npm run test:stripe` now asserts the round trip so the suite is not the only
    // thing standing between this line and a silent regression. Same shape as `refund` above.
    { idempotencyKey: input.idempotencyKey });
    if (!intent.client_secret) throw new Error("Stripe payment intent returned no client_secret");
    return { clientSecret: intent.client_secret, paymentIntentId: intent.id };
  }

  /**
   * Read a PaymentIntent back and report it ONLY if Stripe says it succeeded (issue #827).
   *
   * `status === "succeeded"` is the gate. The success page hands us an id out of a URL, so this
   * is the step that makes the redirect meaningless as evidence: an unknown id, a failed intent
   * or an unpaid one all resolve to `null` and book nothing. A retrieve failure is `null` too —
   * unable-to-verify is not the same as verified, and the webhook is still coming.
   */
  async getSucceededPaymentIntent(paymentIntentId: string): Promise<PaymentSucceeded | null> {
    try {
      return await this.readPaymentIntentSucceeded(paymentIntentId);
    } catch (e) {
      // `null` reads as "not a succeeded payment", and a Stripe outage produces the same
      // answer as a genuinely unpaid intent. The caller cannot tell those apart and does
      // not need to; this line is the only thing that ever will. (The reconciler needs to,
      // and asks `readPaymentIntentSucceeded` instead.)
      logSwallowed(
        "stripe:getSucceededPaymentIntent",
        e,
        `intent ${paymentIntentId} read as not-succeeded because Stripe could not be reached`,
      );
      return null;
    }
  }

  /**
   * The read behind `getSucceededPaymentIntent`, with the catch left off (issue #1236): `null` only
   * when Stripe answered and the intent has not succeeded; a failed retrieve, or an id Stripe does
   * not know, throws.
   */
  async readPaymentIntentSucceeded(paymentIntentId: string): Promise<PaymentSucceeded | null> {
    const pi = await this.#stripe.paymentIntents.retrieve(paymentIntentId);
    if (pi.status !== "succeeded") return null;
    return {
      paymentIntentId: pi.id,
      amountReceivedCents: pi.amount_received,
      currency: pi.currency,
      metadata: pi.metadata ?? {},
      ...paymentMethodOf(pi),
    };
  }

  async getPaymentIntentState(paymentIntentId: string): Promise<PaymentIntentState> {
    try {
      const pi = await this.#stripe.paymentIntents.retrieve(paymentIntentId);
      // The runtime half of the guard above. A status the build does not know reads `"unknown"`
      // rather than `undefined`, and `Object.hasOwn` keeps `"__proto__"` and friends out of the
      // lookup — the same LOW that `/security-review` found in the dispute map at 15.2.
      return Object.hasOwn(INTENT_STATE, pi.status)
        ? INTENT_STATE[pi.status as HandledIntentStatus]
        : "unknown";
    } catch (e) {
      // A read we could not make is not a licence to reuse. Mint fresh.
      //
      // Logged because "unknown" is also what a status Stripe newly invented returns, and
      // the two have opposite meanings for whether our map needs updating. Minting a fresh
      // intent is the safe answer to both and tells you nothing about which happened.
      logSwallowed(
        "stripe:getPaymentIntentState",
        e,
        `intent ${paymentIntentId} state unreadable — a fresh intent will be minted`,
      );
      return "unknown";
    }
  }

  async updatePaymentIntentAmount(
    paymentIntentId: string,
    amountCents: number,
  ): Promise<{ clientSecret: string }> {
    // Deliberately NOT caught. The caller has to know the difference between "raised it" and
    // "could not" — the customer may have completed the first confirm in another tab between the
    // state read and this call, and silently swallowing that would leave them paying the old
    // amount for the new booking, which is the exact defect 15.8 exists to remove.
    const pi = await this.#stripe.paymentIntents.update(paymentIntentId, { amount: amountCents });
    if (!pi.client_secret) throw new Error("Stripe payment intent update returned no client_secret");
    return { clientSecret: pi.client_secret };
  }

  async cancelPaymentIntent(paymentIntentId: string, reason: CancelReason): Promise<void> {
    // Deliberately NOT caught here, for the same reason as the update above: the adapter reports
    // what the provider said and the CALLER decides what it means. Both callers treat a refusal as
    // ordinary and log it, because the states Stripe refuses from are the states we most often find
    // these intents in — already cancelled on a webhook redelivery, or succeeded since we last
    // looked. Swallowing it in the adapter would make "retired" unfalsifiable.
    await this.#stripe.paymentIntents.cancel(paymentIntentId, { cancellation_reason: reason });
  }

  async getReceiptUrl(paymentIntentId: string): Promise<string | undefined> {
    // `latest_charge` comes back as a bare id unless expanded, and the receipt url lives on the
    // charge — so this is one retrieve with an expand rather than two round trips.
    const intent = await this.#stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ["latest_charge"],
    });
    const charge = intent.latest_charge;
    // A string here means the expand didn't take (or the intent has no charge yet). Return
    // nothing rather than a charge id masquerading as a url.
    if (!charge || typeof charge === "string") return undefined;
    return charge.receipt_url ?? undefined;
  }

  async listWebhookEndpoints(): Promise<readonly WebhookEndpointInfo[]> {
    // No pagination handling, and that is a decision rather than an oversight: Stripe caps an
    // account at 16 webhook endpoints (`/webhooks`, "You can register up to 16 webhook
    // endpoints"), and `list` defaults to 10. `limit: 100` therefore returns all of them in one
    // request, and a `has_more` loop would be dead code guarding a ceiling the provider enforces.
    const page = await this.#stripe.webhookEndpoints.list({ limit: 100 });
    return page.data.map((e) => ({
      url: e.url,
      enabled: e.status === "enabled",
      enabledEvents: e.enabled_events,
    }));
  }

  async createCustomer(input: {
    idempotencyKey: string;
    name: string;
    email?: string;
    phone?: string;
    metadata: Record<string, string>;
  }): Promise<{ customerId: string }> {
    const customer = await this.#stripe.customers.create(
      {
        name: input.name,
        metadata: input.metadata,
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
      },
      // The options argument, for the reason `createPaymentIntent`'s comment gives: without it the
      // key is dropped silently and a retry creates a second customer. The sandbox pins the round trip.
      { idempotencyKey: input.idempotencyKey },
    );
    return { customerId: customer.id };
  }

  /**
   * Charge the booking's balance intent against the card saved at booking, with nobody present (issue
   * #1254). Written from Stripe's documentation (`docs.stripe.com/payments/save-and-reuse`, "Charge the
   * saved payment method later"; `docs.stripe.com/api/payment_intents/confirm`;
   * `docs.stripe.com/declines/codes`), read 2026-11-19:
   *
   * - **Confirm with `off_session: true`**, naming the saved `payment_method`. It says the customer is
   *   not in the checkout flow and cannot answer an authentication request; Stripe asks the issuer for
   *   an exemption, and if that is refused "the `PaymentIntent` might throw an error".
   * - **A failed attempt is a 402 `card_error`**, and the intent goes back to `requires_payment_method`.
   *   The reason is on the error: `decline_code` (the issuer's) and `code`.
   * - **Authentication is the one decline that is not the card's fault**: "If the payment failed due to
   *   an `authentication_required` decline code, use the declined PaymentIntent's client secret with
   *   confirmPayment to allow the customer to authenticate the payment." That is `needs_approval`, and
   *   it is the manage page's `Pay balance` form that finishes it. `authentication_not_handled` is
   *   listed as "related": the issuer declined again for want of the same authentication.
   *   `mobile_device_authentication_required` is card-reader only and cannot occur here.
   * - `error_on_requires_action` is not set: with `off_session` a required action surfaces as the decline
   *   above, and a `requires_action` status that comes back anyway is read as `needs_approval` too.
   *
   * The idempotency key is per attempt, so a re-send after a network throw returns Stripe's first
   * answer instead of charging again. Anything that is neither a card decline nor a settled status
   * THROWS, so the caller gives the claim back and the next tick re-sends it.
   */
  async confirmOffSession(input: {
    paymentIntentId: string;
    customerId: string;
    paymentMethodId: string;
    idempotencyKey: string;
  }): Promise<
    | { outcome: "succeeded"; charge: PaymentSucceeded }
    | { outcome: "declined"; declineCode?: string }
    | { outcome: "needs_approval" }
  > {
    let pi: Stripe.PaymentIntent;
    try {
      pi = await this.#stripe.paymentIntents.confirm(
        input.paymentIntentId,
        { off_session: true, payment_method: input.paymentMethodId },
        { idempotencyKey: input.idempotencyKey },
      );
    } catch (e) {
      if (isCardError(e)) {
        const code = e.decline_code ?? e.code;
        if (code !== undefined && NEEDS_APPROVAL_CODES.has(code)) return { outcome: "needs_approval" };
        return { outcome: "declined", ...(code !== undefined ? { declineCode: code } : {}) };
      }
      throw e;
    }
    if (pi.status === "succeeded") {
      return {
        outcome: "succeeded",
        charge: {
          paymentIntentId: pi.id,
          amountReceivedCents: pi.amount_received,
          currency: pi.currency,
          metadata: pi.metadata ?? {},
          ...paymentMethodOf(pi),
        },
      };
    }
    if (pi.status === "requires_action") return { outcome: "needs_approval" };
    if (pi.status === "requires_payment_method") {
      const code = pi.last_payment_error?.decline_code ?? pi.last_payment_error?.code;
      if (code !== undefined && NEEDS_APPROVAL_CODES.has(code)) return { outcome: "needs_approval" };
      return { outcome: "declined", ...(code !== undefined ? { declineCode: code } : {}) };
    }
    throw new Error(`Stripe confirm of ${pi.id} returned status ${pi.status}; neither paid nor declined`);
  }

  parseEvent(rawBody: string, signature: string): PaymentEvent | null {
    // Verify + parse; a bad/absent signature is a client error (400), distinct from a
    // downstream infra failure (500) — so re-throw it as our typed signature error.
    let event: Stripe.Event;
    try {
      event = this.#stripe.webhooks.constructEvent(rawBody, signature, this.#webhookSecret);
    } catch (e) {
      throw new PaymentSignatureError(e instanceof Error ? e.message : "signature verification failed");
    }
    if (event.type === "checkout.session.completed") {
      const s = event.data.object as Stripe.Checkout.Session;
      const paymentIntentId =
        typeof s.payment_intent === "string" ? s.payment_intent : undefined;
      return {
        stripeEventId: event.id,
        type: "checkout_completed",
        data: {
          sessionId: s.id,
          ...(paymentIntentId !== undefined ? { paymentIntentId } : {}),
          amountTotalCents: s.amount_total ?? 0,
          currency: s.currency ?? "usd",
          metadata: (s.metadata ?? {}) as Record<string, string>,
        },
      };
    }
    if (event.type === "charge.refunded") {
      // #616. Fires for EVERY refund on the charge, including one the operator issued by hand
      // in the Stripe dashboard — the case Muster was blind to. `amount_refunded` is the
      // charge's cumulative total, not this refund's delta, which is why the handler can write
      // it straight through `markPaymentRefunded` and be idempotent on redelivery.
      //
      // Keyed on the PaymentIntent rather than the charge: `Payment` records
      // `stripePaymentIntentId` on both the hosted and the Elements path (DEC-134) and has
      // never carried a charge id.
      const c = event.data.object as Stripe.Charge;
      const paymentIntentId =
        typeof c.payment_intent === "string" ? c.payment_intent : undefined;
      // No PaymentIntent on the charge means nothing to reconcile against. Ack and ignore
      // rather than invent a lookup key — the handler's unknown-intent alert would fire on a
      // fabricated one and send the operator hunting for a row that was never written.
      if (paymentIntentId === undefined) return null;
      return {
        stripeEventId: event.id,
        type: "refund_recorded",
        data: {
          paymentIntentId,
          amountRefundedCents: c.amount_refunded ?? 0,
          currency: c.currency ?? "usd",
        },
      };
    }
    if (event.type === "refund.failed") {
      // A refund that failed at the customer's bank (issue #1278, AC24). The metadata is what Muster
      // put on the refund when it sent it: the record's id. A refund made in the dashboard carries
      // none, and the handler ignores it.
      const r = event.data.object as Stripe.Refund;
      const paymentIntentId = typeof r.payment_intent === "string" ? r.payment_intent : undefined;
      if (paymentIntentId === undefined) return null;
      return {
        stripeEventId: event.id,
        type: "refund_failed",
        data: {
          refundId: r.id,
          paymentIntentId,
          amountCents: r.amount,
          metadata: (r.metadata ?? {}) as Record<string, string>,
        },
      };
    }
    if (
      event.type === "charge.dispute.created" ||
      event.type === "charge.dispute.updated" ||
      event.type === "charge.dispute.closed"
    ) {
      // issue #723. All THREE map through one branch on purpose: the ledger cares about the
      // dispute's `status`, not about which lifecycle event carried it. That makes the handler
      // idempotent by construction — a redelivery, or `updated` firing twice with no change,
      // computes the same state and writes the same row.
      //
      // Subscribing to `updated` is not optional. A dispute can OPEN as a `warning_*` inquiry
      // (no funds moved) and later become a real one; that transition arrives as `updated`, and
      // without it Muster would record the inquiry and never learn the money actually left.
      const d = event.data.object as Stripe.Dispute;
      // Same posture as `charge.refunded`: no PaymentIntent means no key to reconcile against.
      // Ack and ignore rather than invent one — a fabricated key would fire the handler's
      // unknown-payment alert and send the operator hunting for a row nobody ever wrote.
      const paymentIntentId =
        typeof d.payment_intent === "string" ? d.payment_intent : undefined;
      if (paymentIntentId === undefined) return null;
      return {
        stripeEventId: event.id,
        type: "dispute_updated",
        data: {
          paymentIntentId,
          state: disputeState(d.status),
          amountCents: d.amount,
          currency: d.currency,
          reason: d.reason,
        },
      };
    }
    if (event.type === "payment_intent.succeeded") {
      const pi = event.data.object as Stripe.PaymentIntent;
      return {
        stripeEventId: event.id,
        type: "payment_succeeded",
        data: {
          paymentIntentId: pi.id,
          amountReceivedCents: pi.amount_received ?? 0,
          currency: pi.currency ?? "usd",
          metadata: (pi.metadata ?? {}) as Record<string, string>,
          ...paymentMethodOf(pi),
        },
      };
    }
    if (event.type === "payment_intent.payment_failed") {
      // A declined card (14.8, criterion 11). Parsed and named so the spine can ignore it on
      // purpose; returning `null` here would ack it too, but as an unrecognised event, and
      // "we decided to do nothing" would be indistinguishable from "we have never heard of this".
      const pi = event.data.object as Stripe.PaymentIntent;
      const code = pi.last_payment_error?.decline_code ?? pi.last_payment_error?.code;
      return {
        stripeEventId: event.id,
        type: "payment_failed",
        data: {
          paymentIntentId: pi.id,
          ...(code !== undefined && code !== null ? { declineCode: code } : {}),
        },
      };
    }
    if (event.type === "payment_intent.processing") {
      // A delayed payment method settling (15.12), which cards only should rule out (issue #1288).
      // Named rather than left to fall through to
      // `null`, which is where it went until now — so an event that means "a booking is in flight
      // for days" was indistinguishable from an event type we have never heard of. The handler
      // acks it and alerts; see `PaymentProcessing` for why it alerts where its neighbours do not.
      const pi = event.data.object as Stripe.PaymentIntent;
      return { stripeEventId: event.id, type: "payment_processing", data: { paymentIntentId: pi.id } };
    }
    if (event.type === "payment_intent.canceled") {
      // A retired intent (15.10). Named on exactly the reasoning above: every cancel Muster makes
      // is one it already knows about — `cancelPaymentIntent` returned before this event existed —
      // so the handler does nothing with it. What the NAME buys is that a cancel made in the Stripe
      // dashboard, by a person, is a thing this code has a word for rather than noise.
      const pi = event.data.object as Stripe.PaymentIntent;
      const reason = pi.cancellation_reason;
      return {
        stripeEventId: event.id,
        type: "payment_canceled",
        data: {
          paymentIntentId: pi.id,
          ...(reason !== undefined && reason !== null ? { reason } : {}),
        },
      };
    }
    return null;
  }
}
