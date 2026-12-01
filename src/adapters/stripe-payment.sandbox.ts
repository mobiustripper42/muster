/**
 * `StripePaymentPort` against the REAL Stripe sandbox — the network half of the adapter.
 *
 *   npm run test:stripe
 *
 * **Why this exists.** Every other layer of the suite talks to `FakePaymentPort`, which is one
 * developer's reading of Stripe's documentation. Twice that reading and Stripe disagreed and the
 * suite stayed green:
 *
 *  - **15.11** computed an idempotency key, put it on the port type, threaded it to the adapter —
 *    and never passed it to Stripe. The fake honoured it; production dropped it.
 *  - **15.6** deleted the charge's metadata and the `purpose` gate that relied on it, and only
 *    `@code-review` reading the diff noticed that the bare PaymentIntent under every hosted balance
 *    payment would now page every admin with "REFUND MANUALLY" (commit 298907a5, issue #1021).
 *
 * `stripe-payment.test.ts` covers the pure half, `parseEvent`, with locally signed payloads. This
 * covers everything that is a network call. Two mechanisms, each suiting its half.
 *
 * **What it cannot cover, by Stripe's design:** the browser. The Payment Element blocks automation
 * (`docs.stripe.com/automated-testing`), so the card form and 3DS stay a hand test. Also not here:
 * which events a deployed endpoint is subscribed to, disputes, a refund that fails at the bank later
 * (the refund cases at the foot of this file say which refunds are here and which are left to the
 * fake), and the Postgres adapter (the flip itself is covered by the repository contract suite). The
 * round trip's reservation lives in an in-memory repository and is gone when the run ends; only the
 * Stripe objects persist.
 *
 * **The raw SDK is used only where the port has no method**: confirming a payment (the customer's
 * browser does that in production) and reading events (Stripe's own record of what it received).
 * Everything the APP runs goes through the port. Adding an events method to production code so a
 * test could read it would be the tail wagging the dog.
 *
 * **The refund cases go around the port in two more places, though the port has both methods**
 * (issue #1245): they read Stripe's list of refunds directly, so a case does not check the port's
 * `refund` with the port's own `listRefunds`, and one case makes a refund directly, standing in for
 * one pressed in the Stripe dashboard that Muster has not heard about.
 *
 * **Not in `npm test` or `verify`**: the default include is `*.test.ts` and this is `*.sandbox.ts`.
 * It needs the network, it is rate-limited, and every run leaves objects in the sandbox account —
 * four paid test charges (one booking, one $50 bare intent, one $1 intent paid to read its card
 * back, one $1 deposit paid to save its card), two $1 off-session balance charges and six cancelled
 * $1 intents. The refund cases add five paid test charges (four bookings and one $1 intent) and six
 * refunds on them (issue #1245). The provider customers
 * the deposit and balance cases create are deleted at the end of each case (issues #1250, #1254).
 * `vitest.sandbox.config.ts` runs it. Folded in from the standalone `db:stripe:cancel` script.
 *
 * **Sandbox only, enforced.** It confirms real PaymentIntents, which moves no money in test mode
 * and would move real money in live mode.
 */
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { InMemoryRepository } from "./in-memory-repository.js";
import { StripePaymentPort } from "./stripe-payment.js";
import type { Offering, Vessel } from "../domain/entities.js";
import { asId } from "../domain/ids.js";
import { processBookingWebhook, type WebhookDeps } from "../reservations/booking-webhook.js";
import { createDeparturePaymentIntent } from "../reservations/create-departure-payment-intent.js";
import {
  finishUnfinishedRefunds,
  REFUND_TAKEOVER_AFTER_MS,
  refundReservation,
  type RefundActor,
  type RefundDeps,
} from "../reservations/refund-payment.js";

// Vitest loads only `VITE_`-prefixed variables on its own.
if (existsSync(".env.local")) process.loadEnvFile(".env.local");

const secretKey = process.env.STRIPE_SECRET_KEY ?? "";
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? "";

// The key itself is never printed — only whether its prefix is the safe one.
if (secretKey !== "" && !secretKey.startsWith("sk_test_")) {
  throw new Error(
    'Refusing to run: STRIPE_SECRET_KEY does not start with "sk_test_". These tests create, confirm ' +
      "and cancel real PaymentIntents. Point .env.local at your sandbox key.",
  );
}

// ── Fixtures for the round trip ──────────────────────────────────────────────

const SMALL = asId<"VesselId">("v-small");
const OFF = asId<"OfferingId">("off-1");
const DATE = "2026-07-04";
const TIME = "13:30";
const NOW = "2026-07-04T12:00:00.000Z";
const now = () => NOW;

// A manning rule so the booking's shift formation runs clean rather than logging a manning error.
const vessel: Vessel = {
  id: SMALL, name: "Small", coiMaxPax: 6,
  manning: [{ roleTypeId: asId<"RoleTypeId">("captain"), count: 1 }],
};
const offering: Offering = {
  id: OFF, tenantId: asId<"TenantId">("t"), name: "Round Trip Cruise", status: "live",
  vesselIds: [SMALL], locationId: asId<"LocationId">("loc-1"),
  schedule: { seasonStart: "2026-06-01", seasonEnd: "2026-08-31", weekdays: [5], departureTimes: [TIME] },
  basePriceCents: 49900, priceVariations: [], extraGuestPriceCents: 5000,
};

async function seededRepo(): Promise<InMemoryRepository> {
  const repo = new InMemoryRepository();
  await repo.saveOffering(offering);
  await repo.saveVessel(vessel);
  // Real rates, so the amount Stripe is asked for is a sum of every money field. The departure is the
  // same day as `NOW`, inside the balance window, so the whole quote is charged (issue #1250).
  await repo.setPaymentConfig({ depositCents: 10000, taxRateBps: 725 }, NOW);
  return repo;
}

function makeDeps(repo: InMemoryRepository, payments: StripePaymentPort) {
  const alert = vi.fn(async (_m: string) => {});
  const deps: WebhookDeps = {
    repo,
    payments,
    now,
    alertPaidButUnbooked: alert,
    sendConfirmation: vi.fn(async () => true),
    notifyCustomerSoldOut: vi.fn(async () => {}),
  };
  return { deps, alert };
}

// ── Stripe helpers — the raw SDK, standing in for the browser and for delivery ─

/**
 * Pay an intent the way the customer's browser would, minus the browser.
 *
 * `return_url` was added while our intents carried `automatic_payment_methods: { enabled: true }`,
 * on which Stripe refuses a server-side confirm without one. Every intent now allows cards alone
 * (issue #1288); nothing here shows whether Stripe still asks for it, so it stays. A test card never
 * redirects, so the url is never visited.
 */
async function payWithTestCard(stripe: Stripe, paymentIntentId: string): Promise<void> {
  const paid = await stripe.paymentIntents.confirm(paymentIntentId, {
    payment_method: "pm_card_visa",
    return_url: "https://example.invalid/return",
  });
  expect(paid.status).toBe("succeeded");
}

/**
 * The event of `type` Stripe wrote for this intent, as Stripe wrote it.
 *
 * Polled because event creation is asynchronous to the call that caused it; in practice it is there
 * on the first or second read. Filtered by `created` so the scan stays inside this run's events.
 *
 * A `charge.refunded` event is about a charge, not an intent, so it is matched on the charge's
 * `payment_intent`. Stripe writes one per refund, each carrying the charge's refunded total at that
 * moment, so the caller names the total it is waiting for.
 */
async function eventFor(
  stripe: Stripe,
  type: "payment_intent.created" | "payment_intent.succeeded",
  paymentIntentId: string,
  sinceUnix: number,
): Promise<Stripe.Event>;
async function eventFor(
  stripe: Stripe,
  type: "charge.refunded",
  paymentIntentId: string,
  sinceUnix: number,
  amountRefundedCents: number,
): Promise<Stripe.Event>;
async function eventFor(
  stripe: Stripe,
  type: "payment_intent.created" | "payment_intent.succeeded" | "charge.refunded",
  paymentIntentId: string,
  sinceUnix: number,
  amountRefundedCents?: number,
): Promise<Stripe.Event> {
  const isOurs = (e: Stripe.Event): boolean => {
    if (type !== "charge.refunded") return (e.data.object as Stripe.PaymentIntent).id === paymentIntentId;
    const charge = e.data.object as Stripe.Charge;
    return charge.payment_intent === paymentIntentId && charge.amount_refunded === amountRefundedCents;
  };
  for (let attempt = 0; attempt < 15; attempt++) {
    const page = await stripe.events.list({ type, created: { gte: sinceUnix }, limit: 100 });
    const hit = page.data.find(isOurs);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Stripe wrote no ${type} for ${paymentIntentId} within 15s`);
}

/**
 * The body and header Stripe would POST, signed with our webhook secret by the SDK's own helper.
 *
 * Signed locally rather than delivered, so `constructEvent` runs for real against a real event
 * body. What that skips is the network hop from Stripe to us — `stripe listen` territory, and the
 * least likely part of this path to regress in code.
 */
function signed(stripe: Stripe, event: Stripe.Event): { rawBody: string; signature: string } {
  const rawBody = JSON.stringify(event);
  const signature = stripe.webhooks.generateTestHeaderString({ payload: rawBody, secret: webhookSecret });
  return { rawBody, signature };
}

/** The message a call threw, or null. The best-effort catches in 15.10 exist because Stripe REFUSES
 *  these calls in ordinary situations, so "it threw" is the assertion, not an accident. */
async function threw(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

const sinceNow = () => Math.floor(Date.now() / 1000) - 5;

const haveKeys = secretKey !== "" && webhookSecret !== "";

if (!haveKeys) {
  describe.skip("Stripe sandbox — SKIPPED: no sandbox keys", () => {
    // Inside `describe.skip`, so it never runs; it exists to print what to set (the script's
    // verbose reporter prints skipped names). Same shape as `postgres-repository.test.ts`.
    // eslint-disable-next-line sonarjs/assertions-in-tests, vitest/expect-expect -- never runs
    it("set STRIPE_SECRET_KEY (sk_test_…) and STRIPE_WEBHOOK_SECRET in .env.local, then `npm run test:stripe`", () => {});
  });
} else {
  const stripe = new Stripe(secretKey);
  const payments = new StripePaymentPort(secretKey, webhookSecret);

  /** A $1 intent, never confirmed unless the case pays it. */
  const mintDollar = (extra: { customerId?: string; setupFutureUsage?: "off_session" } = {}) =>
    payments.createPaymentIntent({
      amountCents: 100,
      currency: "usd",
      description: "muster test:stripe — deposit verification",
      metadata: {},
      idempotencyKey: `sandbox_deposit_${randomUUID()}`,
      ...extra,
    });

  /**
   * A booked real charge: a checkout started through the app's own code, paid with Stripe's test
   * card, and booked by Stripe's own `payment_intent.succeeded` event. The booking round trip asserts
   * on every step of it; the refund cases start from where it ends (issue #1245).
   *
   * `pending` is the reservation as it read BEFORE the card was charged, and `minted` the intent as
   * Stripe held it then.
   */
  async function bookedWithRealCharge() {
    const since = sinceNow();
    const repo = await seededRepo();
    const { deps, alert } = makeDeps(repo, payments);

    const start = await createDeparturePaymentIntent(
      repo,
      payments,
      {
        offeringId: OFF, date: DATE, time: TIME, guestCount: 4, gratuityBps: 2000,
        customerName: "Round Trip", phone: "+12165550148",
        // A fresh holder per run: the idempotency key is derived from the row id, which is
        // random, so reruns never collide with an earlier run's intent.
        holderToken: randomUUID().replaceAll("-", ""),
      },
      now,
    );
    if (!start.ok) throw new Error(`checkout refused: ${start.reason}`);
    const paymentIntentId = start.paymentIntentId;
    const minted = await stripe.paymentIntents.retrieve(paymentIntentId);
    const pending = await repo.getReservationByPaymentIntentId(paymentIntentId);
    if (!pending) throw new Error(`the checkout wrote no reservation for ${paymentIntentId}`);

    await payWithTestCard(stripe, paymentIntentId);
    const event = await eventFor(stripe, "payment_intent.succeeded", paymentIntentId, since);
    const { rawBody, signature } = signed(stripe, event);
    const result = await processBookingWebhook(deps, rawBody, signature);
    // Every caller starts from a booked row: one that did not book fails here, by name, and not
    // three steps later as a refund refused `not_booked`.
    expect(result).toEqual({ handled: true, outcome: "booked" });

    const paymentRows = await repo.listPaymentsForReservation(pending.id);
    return { repo, deps, alert, since, minted, pending, result, reservationId: pending.id, paymentIntentId, paymentRows };
  }

  describe("Stripe sandbox — the booking round trip (issue #1021)", () => {
    it("a booking paid by card books: the row flips, the Payment is written, the charge carries no metadata", async () => {
      const { repo, alert, minted, pending, result, paymentRows: rows } = await bookedWithRealCharge();

      // What Stripe holds is what 15.6 said it should: nothing in metadata, and a description a
      // person can read in the dashboard.
      expect(minted.metadata).toEqual({});
      expect(minted.description).toBe("Round Trip Cruise — 2026-07-04 13:30 · 4 guests · Round Trip");
      expect(pending.status).toBe("pending");
      expect(minted.amount).toBe(pending.invoice!.amountDueNowCents);

      // Booked, and the money off the row.
      expect(result).toEqual({ handled: true, outcome: "booked" });
      const row = (await repo.getReservation(pending.id))!;
      expect(row.status).toBe("booked");
      const [payment, ...more] = rows;
      expect(more).toHaveLength(0);
      expect(payment!.amountCents).toBe(pending.invoice!.amountDueNowCents);
      expect(payment!.taxCents).toBe(pending.invoice!.taxCents);
      expect(payment!.gratuityCents).toBe(pending.invoice!.gratuityCents);
      expect(alert).not.toHaveBeenCalled();
    });

    it("a paid intent that is not ours books nothing and pages nobody (the 15.6 regression)", async () => {
      // The shape that broke: the bare PaymentIntent under a hosted Checkout Session. No
      // metadata, no pending row. Minted through our adapter so its arguments are the app's.
      const since = sinceNow();
      const repo = await seededRepo();
      const { deps, alert } = makeDeps(repo, payments);

      const bare = await payments.createPaymentIntent({
        amountCents: 5000,
        currency: "usd",
        metadata: {},
        idempotencyKey: `sandbox_bare_${randomUUID()}`,
      });
      await payWithTestCard(stripe, bare.paymentIntentId);
      const event = await eventFor(stripe, "payment_intent.succeeded", bare.paymentIntentId, since);
      const { rawBody, signature } = signed(stripe, event);

      const result = await processBookingWebhook(deps, rawBody, signature);

      expect(result).toEqual({ handled: false });
      expect(alert).not.toHaveBeenCalled();
      expect(await repo.listAllReservations()).toHaveLength(0);
      expect(await repo.listAllPayments()).toHaveLength(0);
    });
  });

  describe("Stripe sandbox — minting and retiring an intent (15.10, 15.11)", () => {
    /** A $1 intent, never confirmed — an intention to charge, not a charge. */
    const mint = (idempotencyKey: string) =>
      payments.createPaymentIntent({
        amountCents: 100,
        currency: "usd",
        description: "muster test:stripe — verification, never confirmed",
        metadata: {},
        idempotencyKey,
      });

    it("the idempotency key reaches Stripe: the same key returns the same intent, and Stripe recorded it", async () => {
      const since = sinceNow();
      const key = `sandbox_key_${randomUUID()}`;
      const created = await mint(key);

      // Stripe has no mechanism other than an idempotency key for associating two separate POSTs,
      // so one intent from two creates cannot happen without it. A dropped key yields two payable
      // intents where there should be one — which is exactly what 15.11's first cut shipped.
      const repeated = await mint(key);
      expect(repeated.paymentIntentId, "the key was DROPPED — two intents exist").toBe(
        created.paymentIntentId,
      );

      // And Stripe's own record of the key (`request.idempotency_key` on the event), so the claim is
      // Stripe reporting what it received rather than us reporting what we sent.
      const event = await eventFor(stripe, "payment_intent.created", created.paymentIntentId, since);
      expect(event.request?.idempotency_key).toBe(key);

      await payments.cancelPaymentIntent(created.paymentIntentId, "abandoned");
    });

    it("cancelling retires a live intent: it reads `unknown`, cannot be re-priced, and a second cancel is refused", async () => {
      const created = await mint(`sandbox_cancel_${randomUUID()}`);

      // Live, and payable — which for us means re-priceable (15.8's behaviour, whose residue 15.10
      // cleans up).
      expect(await payments.getPaymentIntentState(created.paymentIntentId)).toBe("reusable");
      expect(await threw(() => payments.updatePaymentIntentAmount(created.paymentIntentId, 200))).toBeNull();

      // 15.10's call. If Stripe rejects our argument shape or the reason string, it fails here.
      expect(await threw(() => payments.cancelPaymentIntent(created.paymentIntentId, "abandoned"))).toBeNull();

      // Stripe's `canceled` arrives as `unknown`, which tells a retry to mint fresh.
      expect(await payments.getPaymentIntentState(created.paymentIntentId)).toBe("unknown");

      // The outcome, not the call: nobody can pay it now.
      expect(
        await threw(() => payments.updatePaymentIntentAmount(created.paymentIntentId, 300)),
        "the amount could still be raised — the intent is still live",
      ).not.toBeNull();

      // The refusal both call sites swallow. On a webhook redelivery this happens every time; if it
      // did NOT throw, the best-effort catches would be dead code guarding nothing.
      expect(
        await threw(() => payments.cancelPaymentIntent(created.paymentIntentId, "duplicate")),
        "Stripe accepted a second cancel, so the swallow guards nothing",
      ).not.toBeNull();
    });
  });

  /**
   * The deposit's half of the adapter (issue #1250): a provider customer to save the card against,
   * an intent asked to keep the card, and the card read back off a succeeded intent.
   */
  describe("Stripe sandbox — the deposit's saved card (issue #1250)", () => {
    it("AC9: createCustomer creates one customer under its idempotency key — the same key returns the same customer", async () => {
      const key = `customer_sandbox_${randomUUID()}`;
      const input = { idempotencyKey: key, name: "Deposit Sandbox", metadata: {} };
      const created = await payments.createCustomer(input);
      try {
        expect(created.customerId).toMatch(/^cus_/);
        const repeated = await payments.createCustomer(input);
        expect(repeated.customerId, "the key was DROPPED — two customers exist").toBe(created.customerId);
        const customer = await stripe.customers.retrieve(created.customerId);
        expect(customer.deleted).not.toBe(true);
        if (!customer.deleted) expect(customer.name).toBe("Deposit Sandbox");
      } finally {
        await stripe.customers.del(created.customerId);
      }
    });

    it("AC9: an intent carries the customer and top-level setup_future_usage only when they are given", async () => {
      const { customerId } = await payments.createCustomer({
        idempotencyKey: `customer_sandbox_${randomUUID()}`,
        name: "Deposit Sandbox",
        metadata: {},
      });
      const saving = await mintDollar({ customerId, setupFutureUsage: "off_session" });
      const plain = await mintDollar();
      try {
        const savingIntent = await stripe.paymentIntents.retrieve(saving.paymentIntentId);
        expect(savingIntent.customer).toBe(customerId);
        // Top-level, not under payment_method_options — so the Payment Element offers only methods
        // that can be charged again off-session.
        expect(savingIntent.setup_future_usage).toBe("off_session");

        const plainIntent = await stripe.paymentIntents.retrieve(plain.paymentIntentId);
        expect(plainIntent.customer).toBeNull();
        expect(plainIntent.setup_future_usage).toBeNull();
      } finally {
        await payments.cancelPaymentIntent(saving.paymentIntentId, "abandoned");
        await payments.cancelPaymentIntent(plain.paymentIntentId, "abandoned");
        await stripe.customers.del(customerId);
      }
    });

    it("AC11: getSucceededPaymentIntent reads the card the intent was paid with as paymentMethodId", async () => {
      const paid = await mintDollar();
      await payWithTestCard(stripe, paid.paymentIntentId);

      const succeeded = await payments.getSucceededPaymentIntent(paid.paymentIntentId);

      // `pm_card_visa` is a test token; Stripe attaches a fresh `pm_…` and that is what the intent
      // names, so the expectation is Stripe's own record of it.
      const intent = await stripe.paymentIntents.retrieve(paid.paymentIntentId);
      expect(typeof intent.payment_method).toBe("string");
      expect(succeeded?.paymentMethodId).toBe(intent.payment_method);
      expect(succeeded?.paymentMethodId).toMatch(/^pm_/);
    });
  });

  /**
   * The scheduled balance charge's half of the adapter (issue #1254): confirm an existing intent
   * against a saved card with nobody present, and read the three outcomes back. Test cards are
   * Stripe's own (`docs.stripe.com/testing`): `pm_card_visa` charges, `pm_card_authenticationRequired`
   * "requires authentication on all transactions, regardless of how the card is set up", and
   * `pm_card_visa_chargeDeclinedInsufficientFunds` declines with `insufficient_funds`.
   */
  describe("Stripe sandbox — the off-session balance charge (issue #1254)", () => {
    /** A customer, a balance intent for $1 on it (cards only, nothing saved — as `ensureBalanceIntent`
     *  makes it), and the card saved to the customer when it can be (issuer-decline test cards cannot
     *  be attached, and are confirmed unattached). Cleaned up by `finish`. */
    async function setup(testCard: string, attach: boolean) {
      const { customerId } = await payments.createCustomer({
        idempotencyKey: `customer_sandbox_${randomUUID()}`,
        name: "Balance Sandbox",
        metadata: {},
      });
      const paymentMethodId = attach
        ? (await stripe.paymentMethods.attach(testCard, { customer: customerId })).id
        : testCard;
      const intent = await payments.createPaymentIntent({
        amountCents: 100,
        currency: "usd",
        description: "muster test:stripe — off-session balance verification",
        metadata: { purpose: "balance" },
        idempotencyKey: `sandbox_balance_${randomUUID()}`,
        customerId,
      });
      return {
        customerId,
        paymentMethodId,
        paymentIntentId: intent.paymentIntentId,
        key: `sandbox_balance_confirm_${randomUUID()}`,
        async finish() {
          // A refusal is ordinary here (a succeeded intent cannot be cancelled), so it is read, not thrown.
          await threw(() => payments.cancelPaymentIntent(intent.paymentIntentId, "abandoned"));
          await stripe.customers.del(customerId);
        },
      };
    }

    it("AC14: an off-session charge of a saved card succeeds, and the repeated key returns the same result", async () => {
      const w = await setup("pm_card_visa", true);
      try {
        const input = {
          paymentIntentId: w.paymentIntentId,
          customerId: w.customerId,
          paymentMethodId: w.paymentMethodId,
          idempotencyKey: w.key,
        };
        const first = await payments.confirmOffSession(input);
        expect(first.outcome).toBe("succeeded");
        if (first.outcome !== "succeeded") return;
        expect(first.charge).toMatchObject({
          paymentIntentId: w.paymentIntentId,
          amountReceivedCents: 100,
          currency: "usd",
          paymentMethodId: w.paymentMethodId,
        });
        expect((await stripe.paymentIntents.retrieve(w.paymentIntentId)).status).toBe("succeeded");

        // Stripe answers the same key with the first result: a re-send after a network failure is
        // not a second charge.
        const again = await payments.confirmOffSession(input);
        expect(again.outcome).toBe("succeeded");
      } finally {
        await stripe.customers.del(w.customerId);
      }
    });

    it("AC14: the always-authenticate card is refused as needs-approval, not as a decline", async () => {
      const w = await setup("pm_card_authenticationRequired", true);
      try {
        const r = await payments.confirmOffSession({
          paymentIntentId: w.paymentIntentId,
          customerId: w.customerId,
          paymentMethodId: w.paymentMethodId,
          idempotencyKey: w.key,
        });
        expect(r).toEqual({ outcome: "needs_approval" });
      } finally {
        await w.finish();
      }
    });

    it("AC14: an insufficient-funds card is declined with its decline code", async () => {
      const w = await setup("pm_card_visa_chargeDeclinedInsufficientFunds", false);
      try {
        const r = await payments.confirmOffSession({
          paymentIntentId: w.paymentIntentId,
          customerId: w.customerId,
          paymentMethodId: w.paymentMethodId,
          idempotencyKey: w.key,
        });
        expect(r).toEqual({ outcome: "declined", declineCode: "insufficient_funds" });
      } finally {
        await w.finish();
      }
    });

    /** Issue #1288: all three payments name cards on `allowed_payment_method_types`, and Stripe reads
     *  the same list back on the old field. */
    it("issue #1288 AC5: the pay-in-full, deposit and balance intents each allow cards alone, and the balance intent saves nothing", async () => {
      const w = await setup("pm_card_visa", true);
      const full = await mintDollar();
      const deposit = await mintDollar({ customerId: w.customerId, setupFutureUsage: "off_session" });
      try {
        for (const [label, id] of [
          ["pay in full", full.paymentIntentId],
          ["deposit", deposit.paymentIntentId],
          ["balance", w.paymentIntentId],
        ] as const) {
          const read = await stripe.paymentIntents.retrieve(id);
          expect(read.allowed_payment_method_types, `${label}: allowed_payment_method_types`).toEqual(["card"]);
          expect(read.payment_method_types, `${label}: payment_method_types`).toEqual(["card"]);
        }

        const intent = await stripe.paymentIntents.retrieve(w.paymentIntentId);
        expect(intent.customer).toBe(w.customerId);
        expect(intent.setup_future_usage).toBeNull();
      } finally {
        await payments.cancelPaymentIntent(full.paymentIntentId, "abandoned");
        await payments.cancelPaymentIntent(deposit.paymentIntentId, "abandoned");
        await w.finish();
      }
    });

    it("issue #1288 AC6: a deposit paid by card saves the card to its customer, and an off-session balance charge of that card succeeds", async () => {
      const { customerId } = await payments.createCustomer({
        idempotencyKey: `customer_sandbox_${randomUUID()}`,
        name: "Deposit Sandbox",
        metadata: {},
      });
      try {
        const deposit = await mintDollar({ customerId, setupFutureUsage: "off_session" });
        await payWithTestCard(stripe, deposit.paymentIntentId);

        const paymentMethodId = (await payments.getSucceededPaymentIntent(deposit.paymentIntentId))?.paymentMethodId;
        expect(paymentMethodId).toMatch(/^pm_/);
        if (paymentMethodId === undefined) return;
        const card = await stripe.paymentMethods.retrieve(paymentMethodId);
        expect(card.customer, "the deposit did not save the card to the customer").toBe(customerId);

        const balance = await mintDollar({ customerId });
        const charged = await payments.confirmOffSession({
          paymentIntentId: balance.paymentIntentId,
          customerId,
          paymentMethodId,
          idempotencyKey: `sandbox_balance_confirm_${randomUUID()}`,
        });
        expect(charged.outcome).toBe("succeeded");
      } finally {
        await stripe.customers.del(customerId);
      }
    });
  });

  /**
   * Refunds against real Stripe (issue #1245). Every other refund test talks to `FakePaymentPort`;
   * these ask Stripe the questions the fake answers from one developer's reading of the docs: does
   * the key reach Stripe, does the record's name come back on the refund, what does Stripe's own
   * `charge.refunded` event carry, and is a refusal an answer.
   *
   * Each case makes its own charge, so they pass in any order.
   *
   * Left to the fake, on purpose: a deposit booking's two charges (the split is arithmetic, and each
   * half is the one call AC1 makes), the sold-out refund (it sends through the same function), and a
   * refund that fails at the bank later (Stripe's test card for it changes only after some minutes,
   * with no stated limit).
   */
  describe("Stripe sandbox — refunds (issue #1245)", () => {
    const OPERATOR: RefundActor = { reason: "operator_refund", actorKind: "admin" };

    function makeRefundDeps(repo: InMemoryRepository, at: () => string = now) {
      const alert = vi.fn(async (_message: string, _href?: string) => {});
      const deps: RefundDeps = { repo, payments, now: at, alert };
      return { deps, alert };
    }

    /** Stripe's own list of the refunds on an intent, read around the port. */
    const refundsAtStripe = async (paymentIntentId: string) =>
      (await stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 })).data;

    it("AC1: a refund pressed in Muster makes one refund at Stripe, for the amount asked, carrying the record's name", async () => {
      const booked = await bookedWithRealCharge();
      const { deps } = makeRefundDeps(booked.repo);

      const outcome = await refundReservation(deps, booked.reservationId, 1000, 0, OPERATOR);

      expect(outcome).toMatchObject({ ok: true, refundedCents: 1000 });
      if (!outcome.ok) return;
      expect(outcome.legs).toHaveLength(1);
      const [record, ...otherRecords] = await booked.repo.listRefundRecordsFor(booked.reservationId);
      expect(otherRecords).toHaveLength(0);
      expect(record).toMatchObject({ state: "whole", movedCents: 1000 });

      // Stripe's record of it, read around the port.
      const atStripe = await refundsAtStripe(booked.paymentIntentId);
      expect(atStripe).toHaveLength(1);
      expect(atStripe[0]).toMatchObject({
        id: outcome.legs[0]!.refundId,
        amount: 1000,
        metadata: { refund_record: record!.id },
      });

      // And the same refund as the port reads it back, which is how the job finds one.
      const viaPort = await payments.listRefunds(booked.paymentIntentId);
      expect(viaPort).toHaveLength(1);
      expect(viaPort[0]).toMatchObject({
        refundId: outcome.legs[0]!.refundId,
        amountCents: 1000,
        metadata: { refund_record: record!.id },
      });
      expect(["failed", "canceled"]).not.toContain(viaPort[0]!.status);

      const [payment] = await booked.repo.listPaymentsForReservation(booked.reservationId);
      expect(payment!.refundedCents).toBe(1000);
    });

    it("AC2: asking Stripe for the same refund twice makes one refund, not two", async () => {
      const paid = await mintDollar();
      await payWithTestCard(stripe, paid.paymentIntentId);

      // Half the charge, so a second refund would be one Stripe ACCEPTS: with the key dropped, this
      // case ends with two refunds rather than with a refusal that hides the drop.
      const input = {
        paymentIntentId: paid.paymentIntentId,
        amountCents: 50,
        idempotencyKey: `sandbox_refund_${randomUUID()}`,
      };
      const first = await payments.refund(input);
      const again = await payments.refund(input);

      expect(again.refundId, "the key was DROPPED — two refunds exist").toBe(first.refundId);
      const atStripe = await refundsAtStripe(paid.paymentIntentId);
      expect(atStripe).toHaveLength(1);
      expect(atStripe[0]).toMatchObject({ id: first.refundId, amount: 50 });
    });

    it("AC3: a refund that reached Stripe before Muster wrote it down is found by the job, which sends no second one", async () => {
      const booked = await bookedWithRealCharge();
      const [payment] = booked.paymentRows;

      // Steps 1 and 2 of a refund, then the break: the record and its leg are written, Stripe made
      // the refund, and nothing after that was saved.
      const recordId = asId<"RefundRecordId">(`rr_${randomUUID()}`);
      const { created } = await booked.repo.createRefundRecord({
        id: recordId,
        reservationId: booked.reservationId,
        reason: "operator_refund",
        actorKind: "admin",
        askedCents: 1000,
        expectedRefundedCents: 0,
        createdAt: NOW,
      });
      expect(created).toBe(true);
      await booked.repo.saveRefundLegs(recordId, [
        { paymentIntentId: booked.paymentIntentId, paymentId: payment!.id, cents: 1000, refundedTotalCents: 1000 },
      ]);
      // NOT the record's own key. If the job failed to find this refund by the record's name, it
      // would send under the record's key, Stripe would accept that as a new refund, and this case
      // would end with two.
      const reachedStripe = await payments.refund({
        paymentIntentId: booked.paymentIntentId,
        amountCents: 1000,
        idempotencyKey: `sandbox_break_${randomUUID()}`,
        metadata: { refund_record: recordId },
      });

      // The job, once the press's hold on the record has aged out.
      const later = new Date(Date.parse(NOW) + REFUND_TAKEOVER_AFTER_MS + 60_000).toISOString();
      const { deps } = makeRefundDeps(booked.repo, () => later);
      const counts = await finishUnfinishedRefunds(deps);

      expect(counts).toMatchObject({ finished: 1, short: 0, errors: 0 });
      const record = await booked.repo.getRefundRecord(recordId);
      expect(record).toMatchObject({ state: "whole", movedCents: 1000 });
      expect(record!.legs).toHaveLength(1);
      expect(record!.legs[0]).toMatchObject({ outcome: "moved", refundId: reachedStripe.refundId });
      const [after] = await booked.repo.listPaymentsForReservation(booked.reservationId);
      expect(after!.refundedCents).toBe(1000);

      const atStripe = await refundsAtStripe(booked.paymentIntentId);
      expect(atStripe, "the job sent a second refund").toHaveLength(1);
      expect(atStripe[0]!.id).toBe(reachedStripe.refundId);
    });

    it("AC4: after two part refunds, Stripe's own refund event gives the total Muster already wrote", async () => {
      const booked = await bookedWithRealCharge();
      const { deps } = makeRefundDeps(booked.repo);
      expect(await refundReservation(deps, booked.reservationId, 1000, 0, OPERATOR)).toMatchObject({ ok: true });
      expect(await refundReservation(deps, booked.reservationId, 500, 1000, OPERATOR)).toMatchObject({ ok: true });

      // Stripe writes one event per refund. The second carries the charge's running total.
      const event = await eventFor(stripe, "charge.refunded", booked.paymentIntentId, booked.since, 1500);
      const { rawBody, signature } = signed(stripe, event);

      // What Muster reads off the event, asserted on its own: the ledger keeps the larger of two
      // totals, so it would read 1500 below even if this were misread as the second refund's 500.
      expect(payments.parseEvent(rawBody, signature)).toMatchObject({
        type: "refund_recorded",
        data: { paymentIntentId: booked.paymentIntentId, amountRefundedCents: 1500 },
      });

      const result = await processBookingWebhook(booked.deps, rawBody, signature);

      expect(result).toEqual({ handled: true, outcome: "refund_recorded" });
      const [payment] = await booked.repo.listPaymentsForReservation(booked.reservationId);
      expect(payment!.refundedCents).toBe(1500);
      expect(booked.alert).not.toHaveBeenCalled();
    });

    it("AC5: a refund Stripe refuses comes back as refused, not as unknown, and nothing is counted as refunded", async () => {
      const booked = await bookedWithRealCharge();
      // The whole charge refunded at Stripe and not through Muster, as a press in the dashboard would
      // be before its event arrives: Muster's ledger still reads nothing refunded.
      const direct = await stripe.refunds.create({ payment_intent: booked.paymentIntentId });
      const { deps } = makeRefundDeps(booked.repo);

      const outcome = await refundReservation(deps, booked.reservationId, 1000, 0, OPERATOR);

      expect(outcome).toMatchObject({ ok: false, reason: "provider_error", refundedCents: 0 });
      const [record, ...otherRecords] = await booked.repo.listRefundRecordsFor(booked.reservationId);
      expect(otherRecords).toHaveLength(0);
      expect(record).toMatchObject({ state: "short", movedCents: 0 });
      expect(record!.legs).toHaveLength(1);
      expect(record!.legs[0]!.outcome).toBe("refused");
      const [payment] = await booked.repo.listPaymentsForReservation(booked.reservationId);
      expect(payment!.refundedCents ?? 0).toBe(0);

      const atStripe = await refundsAtStripe(booked.paymentIntentId);
      expect(atStripe).toHaveLength(1);
      expect(atStripe[0]!.id).toBe(direct.id);
    });
  });
}
