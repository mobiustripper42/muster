import { NextResponse } from "next/server";
import { reformWindow } from "@core/builder/form-shifts.js";
import { logFormAudit } from "@core/oracle/audit-log.js";
import { tick, type TickResult } from "@core/builder/tick.js";
import { HANDLED_EVENT_TYPES, StripePaymentPort } from "@core/adapters/stripe-payment.js";
import { chargeDueBalances } from "@core/reservations/balance-charge.js";
import { finishUnfinishedRefunds } from "@core/reservations/refund-payment.js";
import { reconcileLapsedCheckouts } from "@core/reservations/reconciler.js";
import { retryFailedConfirmations } from "@core/reservations/confirmation-retry.js";
import { alertThatNeverThrows } from "@core/reservations/booking-webhook.js";
import { monitorWebhookEndpoint } from "@core/reservations/webhook-health.js";
import { getRepo } from "../../../lib/repo";
import { tellCustomerOfBalanceFailure } from "../../../lib/balance-notice";
import { tellCustomerOfCancel } from "../../../lib/cancel-notice";
import { forwardFormNotices, relayAsks } from "../../../lib/channel";
import { alertMoneyProblem, forwardBoardAlerts, forwardFormationFailures } from "../../../lib/alert";
import { appBaseUrl } from "../../../lib/base-url";
import { bookingDeps, completionDeps } from "../../../lib/booking-deps";
import { runWaiverReminders } from "../../../lib/waiver-reminders";

/**
 * The engine tick, on a schedule — the DEC-023 "explicit clock op" trigger, fired
 * by Vercel Cron at the first hosted deploy (DEC-033). Vercel GETs this per
 * `vercel.json` `crons`; `tick` advances shift state, fires Tier-1 broadcasts /
 * Tier-2 escalations, and records board landings, and the fired asks are
 * forwarded through the crew channel (DEC-030, same edge wiring as `db:tick` and the
 * app actions).
 *
 * **Why a cron at all** (the design call, DEC-033): shift *state* is still derived
 * lazily on read (`resolveShiftStateOnRead`, the board deriver) — this does NOT
 * poll to compute expiry. It exists only for the irreducible outbound
 * side-effect: actually *sending* the asks. "No babysitting" means asks fire
 * whether or not Eric is looking, so an autonomous trigger is required — a
 * lazy-on-read fire would mean the engine only works when someone's watching.
 * The cadence is loose (15 min) against a 7-day staffing horizon; `tick` is
 * idempotent and guard-railed, so a tick with nothing due is a cheap no-op, and
 * its logic is fully unit-tested with injected `now` via the fake adapter.
 *
 * `runtime = "nodejs"` — `pg` opens a TCP connection the Edge runtime can't.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/**
 * The longest a tick may run, in seconds (DEC-202). The balance job reclaims an attempt claimed more
 * than an hour ago on the strength of this: no run lives that long, so an old unfinished claim has no
 * live owner. Keep it well under `RECLAIM_AFTER_MS` in `src/reservations/balance-charge.ts`.
 */
export const maxDuration = 300;

export async function GET(req: Request) {
  // Vercel sends `Authorization: Bearer <CRON_SECRET>` on cron invocations; a
  // public URL must not be able to trigger ticks. Fail closed if unset.
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  const now = new Date();
  const repo = getRepo();

  // Operator pause gate (#124, DEC-054): the cron still fires every 15 min, but a
  // paused engine no-ops here — staffing arms/disarms from /admin without a
  // redeploy. Default is running (absent flag ⇒ false); pause is an explicit
  // operator state, never inferred. Enforced here at the edge, not in `tick`,
  // so the engine core stays pure.
  // **Formation runs BEFORE the pause gate, deliberately (@code-review).** DEC-054 defines pause
  // as gating `tick()` — asks and escalations, the outbound noise the operator wants to stop.
  // Shift FORMATION is structural bookkeeping, not outbound: it is what turns a paid booking into
  // a crewable day. The first cut sat this after the pause return, which meant a paused engine
  // never formed a shift — and since the booking-path form is best-effort, a booking whose inline
  // form failed while paused had NO path to a shift at all until someone unpaused. Pause was
  // never meant to mean "stop recording what was sold".
  //
  // `tick` still never runs while paused; only the derivation does.
  //
  // Best-effort per leg: a formation, relay or audit failure must not cost this tick the asks and
  // escalations it exists for.
  //
  // `notifyTripChanges: true` (#765) — deliberately, and this is the one caller where it is a
  // judgment call rather than an obvious fix. The old reasoning was that notices should only come
  // from a human action, and a scheduled tick is not one. But the tick is the BACKSTOP for two
  // best-effort callers: the booking webhook and the cancel path both form inline and swallow a
  // failure, and this is what forms the shift when they do. Leaving the flag off meant the
  // backstop path formed silently — the crew member's day moved, the inline notice never fired,
  // and the retry that fixed the shift told nobody either.
  //
  // It cannot chatter: the gate in `form-shifts.ts` is diff-gated against the STORED trip set, so
  // once any caller has formed a change this tick sees no diff and sends nothing. It fires only
  // when this tick is genuinely the first to observe the change — which is exactly the case that
  // was silent.
  let shiftsFormed = 0;
  // #1001: how many vessel-days could not form, and how many alerts that produced. A tick where
  // three boats have no crew used to be byte-identical to a healthy one in this response.
  let formFailures = 0;
  let formFailuresAlerted = 0;
  try {
    // #999: the repair pass. This is the ONE caller that does not know what changed, so it is the
    // one that asks what might have — and it is what lets every other caller name its own
    // vessel-day without any crew transition going unrelayed.
    const form = await reformWindow(repo, now);
    shiftsFormed = form.createdShiftIds.length;
    formFailures = form.failures.length;
    // Relay + audit like every other `formShifts` caller. `cancelledCrew`/`restoredCrew` are NOT
    // gated by `notifyTripChanges`, and after DEC-126 this and the booking webhook are the only
    // triggers left — an unrelayed transition is a crew member who is never told (DEC-084, #244).
    try {
      await forwardFormNotices(form);
    } catch (e) {
      console.error("tick: form-notice relay failed — crew may not have been told", e);
    }
    try {
      await logFormAudit(repo, form, { kind: "engine" }, now);
    } catch (e) {
      console.error("tick: form audit failed — the transition is unrecorded", e);
    }
    // #957: the tick was the thing #957 said would recover a failed booking-time re-form, and it
    // never could — it called the same unscoped `formShifts`, reached the same bad vessel-day and
    // threw the same way. Per-group isolation is what makes the tick a real backstop: every other
    // vessel-day forms, and the ones that cannot land here. They still have no shift (#1001).
    if (form.failures.length > 0) {
      console.error(
        `tick: ${form.failures.length} vessel-day(s) failed to form`,
        form.failures.map((f) => ({ vesselId: f.vesselId, date: f.date, error: String(f.error) })),
      );
      // #1001: and it reaches a PERSON. The line above is a record you consult once you already
      // know something is wrong; this is the thing that tells you. A boat sold with no crew shift
      // is a drop-everything, so it texts every active admin naming the boat and the day — every
      // tick, no dedup. Best-effort: it must never take the tick's own response down.
      formFailuresAlerted = await forwardFormationFailures(form.failures);
    }
  } catch (e) {
    // Since #957 only a failure OUTSIDE the per-vessel-day loop reaches here — reading the event
    // or shift set, not deriving any one day. Nothing formed, so there are no notices to relay,
    // and the `PartialFormError` branch that relayed and audited them has no case left to serve.
    console.error("tick: formShifts failed before forming anything — existing shifts still advance", e);
  }

  // **Is the webhook endpoint still doing its job? (15.16, issue #984)**
  //
  // ABOVE the pause gate, for the reason formation is: DEC-054's pause means "stop asking people
  // to work", never "stop watching the money". A paused engine that silently stopped confirming
  // paid bookings is the worst version of both.
  //
  // **Six runs a day, not ninety-six.** Stripe's per-second rate limit is irrelevant here (100
  // req/s live), but read requests carry a MONTHLY allocation — "an average of 500 per
  // transaction", with a floor of 10,000 for every account (`/rate-limits`). At `*/15` this check
  // alone would spend 2,880 of that floor before a customer did anything. Four-hourly is 180, and
  // an endpoint somebody deleted does not need 15-minute detection: four hours is well inside
  // Stripe's three-day retry window, so the queued events are still redeliverable once it is
  // fixed. The gate is stateless — no column, no cron entry, nothing to keep true.
  let webhookChecked = false;
  let webhookHealthy = false;
  if (now.getUTCHours() % 4 === 0 && now.getUTCMinutes() < 15) {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    // Dark without keys, silently: a dev or preview deploy has no endpoint to check and no
    // operator who wants to hear about it.
    if (secretKey && webhookSecret) {
      try {
        const r = await monitorWebhookEndpoint(
          {
            payments: new StripePaymentPort(secretKey, webhookSecret),
            alert: alertMoneyProblem,
          },
          {
            url: `${appBaseUrl()}/api/webhooks/stripe`,
            events: HANDLED_EVENT_TYPES,
          },
        );
        webhookChecked = r.checked;
        webhookHealthy = r.healthy;
      } catch (e) {
        // Best-effort like every other leg here. `monitorWebhookEndpoint` swallows a provider
        // failure itself; what reaches this catch is `appBaseUrl()` throwing on a prod deploy with
        // APP_BASE_URL unset (`app/lib/base-url.ts:46`) — a real misconfiguration, but one that
        // must not cost this tick its asks and escalations.
        console.error("tick: webhook-endpoint check could not run", e);
      }
    }
  }

  // **Waiver reminders (18.7, issue #1121)** — the booker of each party still signing, on the
  // admin's reminder days, inside the civil send window. `sendWaiverReminders` holds the rules.
  //
  // ABOVE the pause gate: DEC-054's pause stops the engine asking crew to work, and a reminder is a
  // customer's message, not an ask. Reminders have their own off switch — an empty reminder-days
  // list in /admin/waivers. Best-effort like every leg here: it must never cost the tick its asks.
  let remindersSent = 0;
  let remindersFailed = 0;
  try {
    const reminders = await runWaiverReminders();
    remindersSent = reminders.sent;
    remindersFailed = reminders.failed;
  } catch (e) {
    console.error("tick: waiver reminders could not run — no booker was reminded this tick", e);
  }

  // **The scheduled balance charge (19.6, issue #1254)** — each due deposit booking's saved card,
  // charged off-session once per attempt. `chargeDueBalances` holds the rules.
  //
  // ABOVE the pause gate, as the webhook check is: DEC-054's pause means "stop asking people to work",
  // never "stop collecting money" — a paused engine that silently stopped charging balances would
  // leave every booking owing past its due date. Best-effort like every leg here, and dark without
  // Stripe keys (a dev or preview deploy has no card to charge): a throw must not cost this tick its
  // asks and escalations, and the job logs each booking it could not finish.
  let balances = { charged: 0, declined: 0, needsApproval: 0, errors: 0 };
  try {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (secretKey) {
      balances = await chargeDueBalances({
        repo,
        payments: new StripePaymentPort(secretKey, process.env.STRIPE_WEBHOOK_SECRET ?? ""),
        now: () => new Date().toISOString(),
        alertPaidButUnbooked: alertThatNeverThrows(alertMoneyProblem),
        tellBalanceFailed: tellCustomerOfBalanceFailure,
      });
    }
  } catch (e) {
    console.error("tick: the balance charge could not run — no balance was charged this tick", e);
  }

  // **The refund pass (issue #1278)** — every unfinished refund record, asked of Stripe and finished,
  // or given up after 24 hours with an admin told which booking and how much. `finishUnfinishedRefunds`
  // holds the rules.
  //
  // ABOVE the pause gate, beside the balance charge, for the same reason: pausing the engine means
  // "stop asking people to work", never "stop finishing a customer's refund". Dark without Stripe keys.
  // Best-effort like every leg here, and the job counts each record it could not finish. Its alerts and
  // the customer's cancel notice go through the same lanes a press uses.
  let refunds = { finished: 0, short: 0, alerted: 0, errors: 0 };
  try {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (secretKey) {
      refunds = await finishUnfinishedRefunds({
        repo,
        payments: new StripePaymentPort(secretKey, process.env.STRIPE_WEBHOOK_SECRET ?? ""),
        now: () => new Date().toISOString(),
        alert: alertThatNeverThrows(alertMoneyProblem),
        tellCustomer: tellCustomerOfCancel,
      });
    }
  } catch (e) {
    console.error("tick: the refund pass could not run — no unfinished refund was finished this tick", e);
  }

  // **The reconciler (issue #1236)** — each timed-out public checkout with a payment started is asked
  // about once; a paid one is booked through the one confirm, and one Muster cannot get an answer for
  // 2 hours past its window is texted to every admin. `reconcileLapsedCheckouts` holds the rules.
  //
  // ABOVE the pause gate, beside the refund pass, for the same reason: pausing the engine means "stop
  // asking people to work", never "leave a customer who paid unbooked". Dark without Stripe keys, its
  // four counts 0. Best-effort like every leg here, and the job counts each checkout it could not
  // finish.
  let checkouts = { confirmed: 0, nothingPaid: 0, alerted: 0, errors: 0 };
  try {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (secretKey) {
      checkouts = await reconcileLapsedCheckouts(bookingDeps(secretKey, process.env.STRIPE_WEBHOOK_SECRET ?? ""));
    }
  } catch (e) {
    console.error("tick: the reconciler could not run — no timed-out checkout was looked at this tick", e);
  }
  const checkoutCounts = {
    checkoutsConfirmed: checkouts.confirmed,
    checkoutsNothingPaid: checkouts.nothingPaid,
    checkoutsAlerted: checkouts.alerted,
    checkoutErrors: checkouts.errors,
  };

  // **The confirmation retry (issue #1239)** — each booked trip whose confirmation failed and nobody
  // has been told is sent again, for 2 hours after the first failure; then every admin is texted once
  // with a link to the booking and the tick stops. `retryFailedConfirmations` holds the rules.
  //
  // ABOVE the pause gate, beside the reconciler, for the same reason: pausing the engine means "stop
  // asking people to work", never "leave a customer who paid with no link". NOT gated on a Stripe
  // key — it moves no money, and a comp booking (DEC-194) is retried too. Best-effort like every leg
  // here, and the job counts each booking it could not finish.
  let confirmations = { sent: 0, failed: 0, alerted: 0, errors: 0 };
  try {
    confirmations = await retryFailedConfirmations({
      ...completionDeps(),
      alertPaidButUnbooked: alertThatNeverThrows(alertMoneyProblem),
    });
  } catch (e) {
    console.error("tick: the confirmation retry could not run — no failed confirmation was retried this tick", e);
  }
  const confirmationCounts = {
    confirmationsSent: confirmations.sent,
    confirmationsFailed: confirmations.failed,
    confirmationsAlerted: confirmations.alerted,
    confirmationErrors: confirmations.errors,
  };

  if (await repo.isEnginePaused()) {
    return NextResponse.json({
      ok: true,
      paused: true,
      shiftsFormed,
      balancesCharged: balances.charged,
      balancesDeclined: balances.declined,
      balancesNeedingApproval: balances.needsApproval,
      balanceErrors: balances.errors,
      refundsFinished: refunds.finished,
      refundsShort: refunds.short,
      refundsAlerted: refunds.alerted,
      refundErrors: refunds.errors,
      ...checkoutCounts,
      ...confirmationCounts,
      webhookChecked,
      webhookHealthy,
      remindersSent,
      remindersFailed,
      at: now.toISOString(),
    });
  }

  // NOT best-effort, unlike the two legs below (#892). A throw from `tick` means the run failed and
  // has to read as one — hence the rethrow, and the 500 it produces.
  //
  // #1017 narrowed what can get here, and the narrowing is the point: a shift with no required
  // seats used to throw out of the per-shift loop and 500 the whole fleet's run. It is skipped and
  // counted now. What remains is a repo call failing, which is a real whole-run failure — every
  // shift's `saveShift` fails the same way — and still belongs on this path.
  //
  // The catch earns its place only
  // by naming the leg: an unlabelled throw here is indistinguishable in the logs from `getRepo()` at
  // :41 or a rejected CRON_SECRET at :36, and those are three different operator responses.
  // `shiftsFormed` rides along because the formation leg above is best-effort and already durable,
  // so its count is otherwise lost with the response.
  //
  // The message says "may have fired … unrelayed", not "none fired", and the hedge is the accurate
  // part (@code-review). `tick` has no transaction around its per-shift loop — `repository.ts:9`
  // says so outright — and `widenAsk`/`escalate` persist as they go while `firedAsks` is only
  // assembled at the end. So a throw on shift 50 of 100 leaves the first 49 shifts' asks durably
  // committed and thrown away with the exception: never forwarded to the channel, and never re-widened
  // by the next tick, which now reads those seats as already Asked. Crew asked in the database and
  // never texted is the exact state an operator is triaging when they read this line, so the log must
  // not tell them nothing happened. The underlying gap is pre-existing and out of scope here.
  let r: TickResult;
  try {
    r = await tick(repo, now);
  } catch (e) {
    console.error(
      `tick: tick() failed — asks or escalations may have fired and gone unrelayed (shiftsFormed=${shiftsFormed})`,
      e,
    );
    throw e;
  }
  // Edge channel wiring: every ask this tick fired → crew (DEC-030), and every
  // NEW At-Risk landing → the active admins by SMS (DEC-095). Best-effort at the
  // route level too: `tick` already committed its state, so a delivery OR config
  // hiccup (e.g. the alert's APP_BASE_URL guard) must not 500 the cron's own
  // response/monitoring — and an ask-relay failure must not skip the alert, or
  // vice versa. Independent try/catch each.
  try {
    await relayAsks(r.firedAsks);
  } catch (e) {
    console.error("tick: relayAsks failed — asks may not have relayed", e);
  }
  let alertsSent = 0;
  try {
    alertsSent = await forwardBoardAlerts(r.boardLandings);
  } catch (e) {
    console.error("tick: forwardBoardAlerts failed — admin At-Risk alert not sent", e);
  }

  // #1017: shifts the sweep could not derive. This used to be a 500 for the whole fleet;
  // it is now a skip, and a skip that said nothing would be the quieter version of the
  // same bug. No alert lane of its own — the only producer is a vessel with an empty
  // manning rule, which `formShifts` also fails on, so #1001's text has already gone out
  // above naming the boat. This line is the record you consult once you know.
  //
  // The one case where it is the ONLY record: a bad shift dated outside `reformWindow`'s
  // scan, which this unbounded sweep still reaches. See `unmannedShiftIds`' docstring.
  if (r.unmannedShiftIds.length > 0) {
    console.error(
      `tick: ${r.unmannedShiftIds.length} shift(s) skipped — no required seats, so no state to derive (#582). The vessel has no manning rule.`,
      r.unmannedShiftIds,
    );
  }

  return NextResponse.json({
    ok: true,
    at: now.toISOString(),
    // `false`/`false` on the five runs an hour that skip the four-hourly gate, and on any deploy
    // without Stripe keys. A run where `webhookChecked` is true and `webhookHealthy` is false has
    // already texted the admins.
    webhookChecked,
    webhookHealthy,
    remindersSent,
    remindersFailed,
    balancesCharged: balances.charged,
    balancesDeclined: balances.declined,
    balancesNeedingApproval: balances.needsApproval,
    balanceErrors: balances.errors,
    refundsFinished: refunds.finished,
    refundsShort: refunds.short,
    refundsAlerted: refunds.alerted,
    refundErrors: refunds.errors,
    ...checkoutCounts,
    ...confirmationCounts,
    shiftsFormed,
    formFailures,
    formFailuresAlerted,
    shiftsSkipped: r.unmannedShiftIds.length,
    shiftsAdvanced: r.shiftsAdvanced,
    bornFilling: r.bornFilling,
    toAtRisk: r.toAtRisk,
    asksFired: r.asksFired,
    alertsSent,
    shiftsEscalated: r.shiftsEscalated,
    nudgesFired: r.nudgesFired,
    boardLanded: r.boardLanded,
    relayed: r.firedAsks.length,
  });
}
