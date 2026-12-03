/**
 * Customer checkout screen (Phase 12.5, #458, DEC-134) — the second designed public booking
 * surface. Consumes the availability screen's Continue link
 * (`?offering=&date=&time=&guests=`), re-derives availability for that exact slot (a stale
 * link renders an honest sold-out notice, not a doomed form), prices it with the SAME pure
 * money functions the charge builder freezes (fare → tax → service fee → tip tiers), and
 * renders the inline-Elements form.
 *
 * Server-rendered shell + ONE client island (`CheckoutForm`, DEC-133 posture): the form is
 * intrinsically interactive (tip tiles re-total live, the card Element is client-only), so
 * the island owns contact/tip/card/the terms box + the sticky pay bar; everything above it —
 * gates, derivation, money — is computed here and passed as plain data (no functions cross
 * the RSC boundary).
 *
 * `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` is BUILD-INLINED (the `<VersionTag/>` v0.0.0 trap):
 * absent ⇒ a loud configuration-error state, never a silently-broken Element (DEC-134).
 */
import type { Block, Event, Location, Offering, Reservation, Vessel } from "@core/domain/entities.js";
import { vesselDateOf } from "@core/config/tenant.js";
import {
  deriveVirtualAvailability,
  hasDeparted,
  insideBookingCutoff,
  insuranceOnSale,
} from "@core/reservations/availability.js";
import { cancellationTerms, insuranceHint } from "@core/reservations/refund-terms.js";
import { LockedWhilePaying, PaymentLockProvider } from "../../../../components/checkout/payment-lock";
import {
  bookHref,
  buildSlotRows,
  formatClock,
  formatDuration,
  formatShortDay,
} from "@core/reservations/availability-screen.js";
import { checkoutQuote } from "@core/reservations/checkout-quote.js";
import { candidateVessels } from "@core/reservations/claim.js";
import { readContactPhone } from "@core/reservations/contact-phone.js";
import { CallUsToBook } from "../../../../components/checkout/at-contact-phone";
import { AppLink } from "../../../../components/ui/app-link";
import { Notice } from "../../../../components/ui/notice";
import { getRepo } from "../../../lib/repo";
import { logSwallowed } from "../../../lib/swallowed";
import { CheckoutForm } from "./checkout-form";
import { appBaseUrl } from "../../../lib/base-url";
import { Card } from "../../../../components/ui/card";
import { Recap } from "../../../../components/checkout/recap";
import { pageMetadata } from "../../../lib/page-names";

export const metadata = pageMetadata("/book/checkout");

export const dynamic = "force-dynamic";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^\d{2}:\d{2}$/;

type Search = { offering?: string; date?: string; time?: string; guests?: string };

/**
 * Back to the availability screen with everything the customer already chose.
 *
 * This used to build its own query string carrying the offering and the date only, so "Change"
 * dropped the departure and the party size and sent them back to re-pick both — the party
 * silently re-defaulting to the offering's smallest boat (#715). It delegates to the same
 * `bookHref` every link on `/book` uses, which is the point of that function existing: seven
 * call sites, and the one that lived in a different file was the one that forgot an axis.
 */
function backHref(sp: Search, date: string | undefined, time: string | undefined, guests: number): string {
  return bookHref({
    ...(sp.offering !== undefined ? { offering: sp.offering } : {}),
    ...(date !== undefined ? { date } : {}),
    ...(time !== undefined ? { time } : {}),
    ...(Number.isFinite(guests) && guests > 0 ? { guests } : {}),
  });
}

export default async function CheckoutPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const guests = Number(sp.guests ?? 0);
  const validParams =
    Boolean(sp.offering) &&
    Boolean(sp.date && ISO_DAY.test(sp.date)) &&
    Boolean(sp.time && HHMM.test(sp.time)) &&
    Number.isInteger(guests) &&
    guests >= 1;
  if (!validParams) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <Notice>
          This checkout link is incomplete.{" "}
          <AppLink href="/book" className="font-semibold text-accent underline">
            Pick a date &amp; time
          </AppLink>{" "}
          to start a booking.
        </Notice>
      </main>
    );
  }

  let offerings: Offering[];
  let vessels: Vessel[];
  let blocks: Block[];
  let events: Event[];
  let reservations: Reservation[];
  let locations: Location[];
  let config: Awaited<ReturnType<ReturnType<typeof getRepo>["getPaymentConfig"]>>;
  let bookingCutoffHours: number;
  try {
    const repo = getRepo();
    [offerings, vessels, blocks, events, reservations, locations, config, bookingCutoffHours] = await Promise.all([
      repo.listOfferings(),
      repo.listVessels(),
      repo.listBlocks(),
      repo.listEvents(),
      repo.listAllReservations(),
      repo.listLocations(),
      repo.getPaymentConfig(),
      repo.getBookingCutoffHours(),
    ]);
  } catch (e) {
    // Money path, and the last screen before payment — `getPaymentConfig()` is in
    // this read, so a failure here is a customer who reached checkout and could
    // not pay.
    logSwallowed("book/checkout", e, "the checkout page did not load — the customer could not pay");
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <Notice tone="bad">Couldn&rsquo;t load this checkout. Please try again in a moment.</Notice>
      </main>
    );
  }

  const chosen = offerings.find((o) => String(o.id) === sp.offering && o.status === "live");
  if (!chosen) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <Notice>
          That cruise isn&rsquo;t bookable anymore.{" "}
          <AppLink href="/book" className="font-semibold text-accent underline">
            See what&rsquo;s available
          </AppLink>
          .
        </Notice>
      </main>
    );
  }

  // Re-derive availability for the exact slot — a stale link (someone else booked it, a
  // block landed, the day passed) gets an honest notice instead of a doomed form.
  //
  // **Still no `asOf` here, deliberately, after #620 added it to /book.** Without it the deriver
  // treats no `pending` row as live, so this render ignores in-flight checkouts entirely — and it
  // must. The diagnosis on that issue named both call sites; its acceptance named only `/book`,
  // and this one should stay as it is.
  //
  // The reason survived 14.7 changing what occupies a slot. It used to be that a `CheckoutHold`
  // carried no customer identity, so there was no way to tell YOUR hold from a rival's at render
  // time. A `pending` row DOES carry `holderToken`, but `deriveVirtualAvailability` takes no
  // exemption argument — it is a pure read model with no notion of who is asking. Pass `asOf`
  // here and anyone who backs into this page while holding the slot is told it is sold out, by
  // their own row. `claimDepartureSlot` (which does exempt by token) remains authoritative, and
  // the write CAS is the real backstop either way.
  const today = vesselDateOf(new Date());
  const date = sp.date!;
  const time = sp.time!;
  const slots =
    date >= today
      ? deriveVirtualAvailability({
          offerings: [chosen],
          vessels,
          dateRange: { start: date, end: date },
          blocks,
          events,
          reservations,
        })
      : [];
  // `buildSlotRows` takes the party size since #715, so the fit test it used to be handed
  // separately (`guests <= row.capacity`) is now `row.fits` — the same predicate, computed once.
  const row = buildSlotRows(slots.filter((s) => s.date === date), guests).find((r) => r.time === time);
  const bookable = row !== undefined && !row.soldOut && row.fits;
  if (!bookable) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <h1 className="text-xl font-semibold">That departure is no longer available</h1>
        <p className="mt-2 text-muted">
          {formatShortDay(date)} · {formatClock(time)} sold out or went off the schedule while
          you were deciding. Nothing was charged.
        </p>
        <p className="mt-4">
          <AppLink
            href={backHref(sp, date, time, guests)}
            className="btn-primary"
          >
            Pick another time
          </AppLink>
        </p>
      </main>
    );
  }

  // The booking cutoff (DEC-193) — the checkout's re-check, so a customer who opens this page
  // inside the cutoff is told to call before typing anything rather than refused on submit. A
  // direct clock check, because the derivation above deliberately passes no `asOf` (see its
  // comment) and so cannot flag the slot. A trip that has already LEFT is not sent to the phone:
  // the claim refuses it as `departed`, which is the true answer.
  const nowIso = new Date().toISOString();
  if (!hasDeparted(date, time, nowIso) && insideBookingCutoff(date, time, nowIso, bookingCutoffHours)) {
    // Read only on this branch, so a checkout that shows no number makes no extra read (issue
    // #1159). Never throws.
    const contactPhone = await readContactPhone(getRepo());
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <h1 className="text-xl font-semibold">Too late to book online</h1>
        {/* The first half is a template literal, so the spacing around the date and time can't be
            lost in JSX text compilation. */}
        <p className="mt-2 text-muted">
          {`${formatShortDay(date)} · ${formatClock(time)} is too close to departure to book online. `}
          <CallUsToBook phone={contactPhone} />. Nothing was charged.
        </p>
        <p className="mt-4">
          <AppLink
            href={backHref(sp, date, time, guests)}
            className="btn-primary"
          >
            Pick another time
          </AppLink>
        </p>
      </main>
    );
  }

  // The build-inlined publishable key (DEC-134). Missing ⇒ loud config error, no Element.
  const publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  if (!publishableKey) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <Notice tone="bad">
          <b>Checkout is not configured.</b> NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY is not set for
          this deployment, so the payment form can&rsquo;t load. No charge is possible until it
          is. (Operators: set it in the host env — it is build-inlined, so a redeploy is
          required.)
        </Notice>
      </main>
    );
  }

  // ── Money: the quote the charge will be priced from (16.1d, `checkout-quote.ts`) ──
  // Priced on THE boat the claim will take: the first open, fitting hull in `candidateVessels`
  // order — smallest that fits (#715, DEC-109). The screen used to compose its own fare from the
  // row's lowest price and smallest cap, which could describe two different boats; now it reads
  // the same `priceBooking` the pending row freezes and Stripe is charged from.
  const openHere = new Set(
    slots.filter((s) => s.date === date && s.time === time && s.status === "available").map((s) => String(s.vesselId)),
  );
  const boatId = candidateVessels({ offering: chosen, vessels, date, time, guestCount: guests, blocks }).find((id) =>
    openHere.has(String(id)),
  );
  const boat = vessels.find((v) => String(v.id) === String(boatId));
  if (!boat) {
    // `bookable` above found an open boat that fits, so this is unreachable unless the deriver and
    // the claim's ordering disagree about which boats exist — say so rather than price nothing.
    logSwallowed("book/checkout", new Error("no priceable boat"), `bookable slot ${date} ${time} had no candidate vessel`);
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <Notice tone="bad">Couldn&rsquo;t price this departure. Please try again in a moment.</Notice>
      </main>
    );
  }
  const quote = checkoutQuote(
    {
      offering: chosen,
      vessel: boat,
      vesselId: boat.id,
      events,
      config,
      date,
      time,
      guestCount: guests,
    },
    // The clock the deposit is judged by (issue #1250): outside the balance window the quote carries
    // it, inside it the screen shows the whole quote. The write judges it again on its own clock.
    nowIso,
  );
  const { tiers, defaultBps, ...money } = quote;

  const location = locations.find((l) => String(l.id) === String(chosen.locationId));
  const durationLabel = formatDuration(chosen.tripLengthMinutes);
  const dateTimeLabel = `${formatShortDay(date)} · ${formatClock(time)}`;
  const base = appBaseUrl();

  return (
    <main className="min-h-screen bg-bg px-3 py-6 sm:px-4 sm:py-8">
      {/* One lock for the whole screen while a payment is in flight (issue #1082 part A): the form
          turns it on, and the header's ‹ and the trip card's Change go inert with the form body. */}
      <PaymentLockProvider>
      <Card pad="none" className="mx-auto flex w-full max-w-[560px] flex-col overflow-hidden">
        {/* header — same shell as /book */}
        <LockedWhilePaying className="flex flex-none items-center gap-2.5 border-b border-line px-4 py-3">
          <AppLink
            href={backHref(sp, date, time, guests)}
            aria-label="Back to date & time"
            className="btn-icon"
          >
            ‹
          </AppLink>
          <div className="flex min-w-0 flex-col">
            <b className="truncate text-[13.5px] font-semibold">Checkout</b>
            <span className="text-[11.5px] text-muted">Private charter</span>
          </div>
          <span className="ml-auto flex items-center gap-1.5 text-[11.5px] font-semibold text-ok">🔒 Secure</span>
        </LockedWhilePaying>

        <div className="flex flex-col overflow-y-auto">
          {/* hero */}
          <div className="border-b border-line bg-gradient-to-br from-accent/10 to-transparent px-[18px] py-4">
            <h1 className="text-[19px] font-semibold tracking-[-0.01em]">{chosen.name}</h1>
            <div className="mt-1 text-[12.5px] text-muted">
              {[location?.name, durationLabel && `${durationLabel} on the water`]
                .filter(Boolean)
                .join(" · ")}
            </div>
          </div>

          {/* your trip — the picked slot, changeable (locked while paying, with the header) */}
          <LockedWhilePaying className="px-[18px] pt-4">
            <Recap label="Your trip" changeHref={backHref(sp, date, time, guests)}>
              <b className="font-semibold">{dateTimeLabel}</b>
              <span className="text-muted"> · {guests} {guests === 1 ? "guest" : "guests"}</span>
            </Recap>
          </LockedWhilePaying>

          <CheckoutForm
            publishableKey={publishableKey}
            returnUrl={`${base}/book/success`}
            slot={{ offeringId: String(chosen.id), date, time, guests }}
            money={money}
            tiers={tiers}
            defaultBps={defaultBps}
            cancellationTerms={{ standard: cancellationTerms(false), flex: cancellationTerms(true) }}
            insuranceHint={insuranceHint("customer")}
            // Not offered inside the 72 hours it buys (16.8); the write refuses it there too.
            insuranceOffered={insuranceOnSale(date, time, nowIso)}
          />
        </div>
      </Card>
      </PaymentLockProvider>
    </main>
  );
}
