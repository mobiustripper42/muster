/**
 * Customer availability screen (Phase 12.4, #457) — "Date & time", the first designed public
 * booking surface. Replaces the throwaway 11.6 harness that lived here (DEC-108). Re-expresses
 * the approved mockup (docs/design/mockups — "Muster · Customer booking flow", screen 1) against
 * Muster's own design tokens (DEC-021: read the mockup's values, don't import them).
 *
 * Zero-JS except one island (DEC-133): date and time are picked by `AppLink` server navigation
 * — each `scroll={false}`, so choosing a date or a departure leaves you where you were rather
 * than throwing you back to the hero on every pick;
 * only the guest stepper is client, so the running total moves live. The picked base price comes
 * from the URL-selected slot (server-derived), the guest count from the URL too — the footer's
 * Continue link carries both to checkout (`/book/checkout`, built in 12.5).
 *
 * **The order is guests → date → time → continue (#715).** It used to be the reverse, and the
 * page's own header said so. Party size is the first thing that decides what a customer can buy
 * and it was the last thing we asked: the hero advertised the fleet's biggest boat, the calendar
 * offered every day that had any boat free, and a party of 15 discovered at checkout that the
 * only hull open that afternoon takes 12. Guests now filter the calendar and the departure list,
 * which is why the count is a URL param rather than island state — the server needs it. The
 * operator's standard, and the acceptance behind the acceptance: **never show a customer
 * something they cannot buy.**
 */
import type { Block, Event, Location, Offering, Reservation, Vessel } from "@core/domain/entities.js";
import { vesselDateOf } from "@core/config/tenant.js";
import { deriveVirtualAvailability, type VirtualSlot } from "@core/reservations/availability.js";
import {
  boatsOpenLabel,
  bookHref,
  buildMonthCalendar,
  buildSlotRows,
  formatClock,
  formatDuration,
  formatShortDay,
  guestPricing,
  offeringCapacity,
  offeringMinCapacity,
  shiftMonth,
  shortClock,
  type SlotRow,
} from "@core/reservations/availability-screen.js";
import { formatCents } from "@core/reservations/calendar-detail.js";
import { readContactPhone } from "@core/reservations/contact-phone.js";
import { CallUsToBook } from "../../../components/checkout/at-contact-phone";
import { AppLink } from "../../../components/ui/app-link";
import { Notice } from "../../../components/ui/notice";
import { getRepo } from "../../lib/repo";
import { logSwallowed } from "../../lib/swallowed";
import { BookingProvider, Footer, GuestCard } from "./book-controls";
import { Card } from "../../../components/ui/card";
import { tileLook } from "../../../components/ui/choice";
import { pageMetadata } from "../../lib/page-names";

export const metadata = pageMetadata("/book");

export const dynamic = "force-dynamic";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DOW = ["S", "M", "T", "W", "T", "F", "S"];

// A legend key is a mark, not a box (issue #484, part 5): a 10px square keeps its 3px corner,
// where the box radius would round it into a dot unlike the day cells it labels.
// eslint-disable-next-line muster/radius -- mark (issue #484)
const LEGEND_KEY = "h-2.5 w-2.5 rounded-[3px] border";

type Search = { offering?: string; date?: string; time?: string; guests?: string };

const LABEL_TONE = { open: "text-ok", tight: "text-warn", sold: "text-muted" } as const;

/**
 * A departure row's status column: its words and their tone.
 *
 * - **Inside the booking cutoff** (DEC-193): "Call to book". The boats are free and the website
 *   can't sell them, so neither "Sold out" nor a boat count is true.
 * - **Free but too small for this party**: "12 max" rather than "Sold out" — the boats are sitting
 *   there, and telling a party of 15 they were beaten to it is both false and unactionable; this is
 *   actionable, drop to 12 and it opens up. "12 max", not "Takes 12" (operator, 2026-08-16): it
 *   sits in the same column as "1 boat left", so it reads as a status. No seat word (DEC-125): the
 *   number is the boat's whole-boat capacity, not a count of anything for sale.
 * - **Otherwise** the boats-open label, in its own tone.
 */
function rowStatus(r: SlotRow): { text: string; cls: string } {
  if (r.phoneOnly) return { text: "Call to book", cls: "text-warn" };
  if (!r.soldOut && !r.fits) return { text: `${r.capacity} max`, cls: "text-muted" };
  const label = boatsOpenLabel(r.boatsOpen);
  return { text: label.text, cls: LABEL_TONE[label.tone] };
}

export default async function BookPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  let offerings: Offering[];
  let vessels: Vessel[];
  let blocks: Block[];
  let events: Event[];
  let reservations: Reservation[];
  let locations: Location[];
  let bookingCutoffHours: number;
  // One instant for the whole render, handed to the deriver as `asOf` below — every pending row's
  // liveness is decided against it, so one can't be live for one reader and lapsed for another
  // (issue #713).
  const asOf = new Date().toISOString();
  try {
    const repo = getRepo();
    [offerings, vessels, blocks, events, reservations, locations, bookingCutoffHours] = await Promise.all([
      repo.listOfferings(),
      repo.listVessels(),
      repo.listBlocks(),
      repo.listEvents(),
      repo.listAllReservations(),
      repo.listLocations(),
      repo.getBookingCutoffHours(),
    ]);
  } catch (e) {
    // Revenue surface: this is the public booking calendar, and a customer who
    // hits this notice leaves. Nobody who sees it can report it usefully.
    logSwallowed("book", e, "the availability calendar did not load — customers cannot book");
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <Notice tone="bad">Couldn&rsquo;t load availability. Please try again in a moment.</Notice>
      </main>
    );
  }

  const live = offerings.filter((o) => o.status === "live");
  if (live.length === 0) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-16">
        <h1 className="text-xl font-semibold">Nothing on the schedule yet</h1>
        <p className="mt-2 text-muted">There are no bookable cruises right now. Check back soon.</p>
      </main>
    );
  }

  // Resolve the offering: the ?offering param, else the sole live one, else a thin picker.
  // eslint-disable-next-line sonarjs/no-nested-conditional -- baselined, lift to a named function (#928)
  const chosen = sp.offering ? live.find((o) => String(o.id) === sp.offering) : live.length === 1 ? live[0] : undefined;
  if (!chosen) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-10">
        <h1 className="mb-4 text-xl font-semibold">Choose a cruise</h1>
        <div className="flex flex-col gap-3">
          {live.map((o) => (
            <Card
              key={String(o.id)}
              href={bookHref({ offering: String(o.id) })}
              as={AppLink} edge="link"
            >
              <div className="font-semibold">{o.name}</div>
              {o.description && <div className="mt-1 text-sm text-muted line-clamp-2">{o.description}</div>}
            </Card>
          ))}
        </div>
      </main>
    );
  }

  const offeringId = String(chosen.id);
  const location = locations.find((l) => String(l.id) === String(chosen.locationId));
  const cap = offeringCapacity(chosen, vessels);

  // Party size, resolved before anything else is derived — it filters everything below (#715).
  // Both bounds are read off THIS offering's boats: nothing here knows the fleet is 12/14/16.
  //
  // The default is the SMALLEST boat, not 1 and not 2. Landing there means the customer opens on
  // the fullest calendar the offering can show — every hull fits, so nothing is filtered out —
  // and days only start disappearing once they step past a boat. Starting at the largest would
  // do the opposite and open on the emptiest month.
  const minCap = offeringMinCapacity(chosen, vessels);
  const parsedGuests = sp.guests !== undefined ? Number.parseInt(sp.guests, 10) : NaN;
  const guests = Number.isFinite(parsedGuests)
    ? Math.min(Math.max(parsedGuests, 1), Math.max(cap, 1))
    : Math.max(minCap, 1);
  // Only carried on this page's own links once the customer has actually chosen — the first
  // visit keeps a clean URL, and re-resolves to the same default on arrival.
  const hrefGuests = sp.guests !== undefined ? guests : undefined;

  // Month window: the month of ?date, else today's. Derive availability across the whole month so
  // every future day gets a state; past days fall to `off` in the view model regardless.
  const today = vesselDateOf(new Date());
  const anchor = sp.date && ISO_DAY.test(sp.date) ? sp.date : today;
  const year = Number(anchor.slice(0, 4));
  const month = Number(anchor.slice(5, 7));
  const monthStart = `${anchor.slice(0, 7)}-01`;
  const monthEnd = shiftMonth(year, month, 1).first > monthStart ? shiftMonth(year, month, 1).first : monthStart;
  // Derive over [monthStart, lastDayOfMonth]. lastDay = day before next month's first.
  const lastDay = new Date(Date.parse(`${monthEnd}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

  // `asOf` (#620). A slot another customer is actively paying for must not render as available —
  // before that was passed, the loser walked the whole funnel and the write CAS rejected them at
  // the end with "that departure was just taken while you were checking out".
  //
  // `asOf` is required for a live pending row to count at all — absent, the deriver treats none as
  // live (conservative by design, since the CAS is still the real backstop). Vessel-local day for
  // the window, UTC instant for the payment window, which is compared string-lexically.
  //
  // Until 14.7 a `holds` array was passed beside it, read from `checkout_holds`. That table is
  // gone: a customer at Stripe is a `pending` reservation, and `reservations` already carries it.
  const slots = deriveVirtualAvailability({
    offerings: [chosen],
    vessels,
    dateRange: { start: monthStart, end: lastDay },
    blocks,
    events,
    reservations,
    // The SAME instant the reads above ran under (issue #713) — a second `new Date()` here could
    // disagree with the first by however long they took.
    asOf,
    // DEC-193: a departure inside the cutoff stays open but is flagged `phoneOnly` — this page
    // offers it as "Call to book", and the claim refuses it by name.
    bookingCutoffHours,
  });
  const slotsByDate = new Map<string, VirtualSlot[]>();
  for (const s of slots) {
    const arr = slotsByDate.get(s.date);
    if (arr) arr.push(s);
    else slotsByDate.set(s.date, [s]);
  }

  // Selected date: the ?date if it's this month, in the future, and has availability; else null.
  // Deliberately NOT gated on the party fitting: stepping the count up past the boats that run
  // on your chosen day should keep you on that day and explain, not silently drop the selection.
  const selectedDate =
    sp.date && ISO_DAY.test(sp.date) && sp.date >= today && slotsByDate.has(sp.date) ? sp.date : null;
  const calendar = buildMonthCalendar(year, month, slotsByDate, selectedDate, today, guests);

  const rows: SlotRow[] = selectedDate ? buildSlotRows(slotsByDate.get(selectedDate) ?? [], guests) : [];
  // Bookable = free AND big enough AND sold online. `fits` is what changed here: a departure with
  // two open boats that both seat 12 is not a departure a party of 14 can be auto-selected onto,
  // and a phone-only one (DEC-193) is not one anybody can be auto-selected onto.
  const availRows = rows.filter((r) => !r.soldOut && r.fits);
  // The picked day has nothing to sell online but something to sell by phone: say so, once, above
  // the rows. A day with some times still online needs no notice — the rows say which is which.
  const phoneDay = availRows.length === 0 && rows.some((r) => r.phoneOnly);
  // The operator's number, read only on the day that shows it (issue #1159). Never throws.
  const contactPhone = phoneDay ? await readContactPhone(getRepo()) : null;
  // The legend's "Call to book" key appears only in a month that has such a day — at the fallback
  // (no cutoff) it would explain a state that never shows. The picked day draws as `selected`, so
  // it counts through `phoneDay` rather than its cell.
  const monthHasPhoneDay = phoneDay || calendar.days.some((d) => d.state === "phone");
  // Selected time: ?time if still bookable for this party, else the first row that is.
  const selectedRow =
    (sp.time && availRows.find((r) => r.time === sp.time)) || availRows[0] || undefined;

  const baseCents = selectedRow ? selectedRow.priceCents : null;
  // Pricing reads the boat this party will actually be PUT ON — the smallest that fits, which is
  // the order `candidateVessels` claims in (DEC-109). `guestPricing` falls back to it for the
  // included count, and on a 12/14/16 departure a party of 12 is going on the 12; quoting them
  // "16 guests included" describes a hull the claim would hand to somebody else.
  //
  // The STEPPER's ceiling is a different number again (`cap`, the offering's largest boat):
  // guests are chosen before a departure is, so at first render there is no slot to read from.
  const slotCap = selectedRow ? selectedRow.boatCapacity : minCap || cap;
  const fare = baseCents !== null ? guestPricing(chosen, slotCap, baseCents, guests) : null;
  // What the hero promises. Once a day is picked, the fleet-wide maximum is a claim about boats
  // that may not run that day — the exact lie #715 is about — so it narrows to the day's real
  // ceiling. Before that, the offering's largest boat is honest: it IS the most this trip can
  // ever take.
  const dayCap = selectedDate
    ? Math.max(0, ...rows.filter((r) => !r.soldOut).map((r) => r.capacity))
    : cap;
  const durationLabel = formatDuration(chosen.tripLengthMinutes);
  const dateTimeLabel = selectedDate && selectedRow ? `${formatShortDay(selectedDate)} · ${formatClock(selectedRow.time)}` : null;
  const continueBase =
    selectedDate && selectedRow
      ? `/book/checkout?offering=${encodeURIComponent(offeringId)}&date=${selectedDate}&time=${encodeURIComponent(selectedRow.time)}`
      : null;
  const prev = shiftMonth(year, month, -1);
  const next = shiftMonth(year, month, 1);
  const canPrev = prev.first >= `${today.slice(0, 7)}-01`; // don't page before the current month

  return (
    <main className="min-h-screen bg-bg px-3 py-6 sm:px-4 sm:py-8">
      <Card pad="none" className="mx-auto flex w-full max-w-[900px] flex-col overflow-hidden">
        {/* header */}
        <div className="flex flex-none items-center gap-2.5 border-b border-line px-4 py-3">
          {live.length > 1 && (
            <AppLink
              href={bookHref({})}
              aria-label="Back to cruises"
              className="btn-icon"
            >
              ‹
            </AppLink>
          )}
          <div className="flex min-w-0 flex-col">
            <b className="truncate text-[13.5px] font-semibold">Book a cruise</b>
            <span className="text-[11.5px] text-muted">Private charter</span>
          </div>
          {/* This slot held a static "🔒 Secure" badge — no mockup and no decision behind it, not
              a link, and making a claim nothing verifies. It is the most visible spot on the one
              muster URL a customer who lost their link is likely to reach, so it earns its place
              as the recovery entry point instead (operator, 2026-08-15). */}
          {/* Two lines rather than one (operator, 2026-08-15): "Already booked?" is what makes
              the link legible to someone scanning — without it, "Find my booking" reads as a
              feature of the page they are already on. Stacked so the pair doesn't crowd the
              title at 375px, and the question sits INSIDE the link so the whole block is one
              44px tap target rather than a label beside a small hyperlink. */}
          <AppLink
            href="/b/find"
            className="ml-auto flex min-h-[44px] flex-none items-center"
          >
            {/* The stack lives in an inner wrapper, NOT on the anchor. `AppLink` wraps its
                children in `NavLinkLabel` — a `relative inline-flex items-center` span for the
                nav spinner — so a `flex-col` on the anchor never reaches these two and they
                render side by side. Column + centred here, inside that wrapper. */}
            <span className="flex flex-col items-center leading-tight">
              <span className="text-[10.5px] text-muted">Already booked?</span>
              <span className="text-[11.5px] font-semibold text-accent">Find my booking</span>
            </span>
          </AppLink>
        </div>

        <BookingProvider
          baseCents={baseCents}
          included={fare?.included ?? slotCap}
          extraPriceCents={chosen.extraGuestPriceCents}
          cap={cap}
          guests={guests}
          offering={sp.offering}
          date={selectedDate ?? sp.date}
          time={selectedRow?.time ?? sp.time}
        >
          <div className="flex flex-col overflow-y-auto">
            {/* hero */}
            {/* Mockup delta: its uppercase eyebrow is the fleet BRAND ("Brew Boat"). No tenant
                brand string exists in config yet (BrewBoat is only hard-coded in comments), so the
                eyebrow is dropped rather than repeating the offering name or inventing a brand —
                it fills in when tenant branding lands. */}
            <div className="border-b border-line bg-gradient-to-br from-accent/10 to-transparent px-[18px] py-4">
              <h1 className="text-[19px] font-semibold tracking-[-0.01em]">{chosen.name}</h1>
              <div className="mt-1 text-[12.5px] text-muted">
                {[
                  location?.name,
                  durationLabel && `${durationLabel} on the water`,
                  dayCap > 0 && (selectedDate ? `up to ${dayCap} guests that day` : `up to ${dayCap} guests`),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </div>

            {/* Guests FIRST (#715) — above the calendar, because it decides what the calendar is
                allowed to offer. Full width rather than in the right-hand column: on md+ the
                column sits beside the calendar, and a control the customer is meant to use before
                the calendar cannot live to its right. */}
            <div className="border-b border-line px-[18px] py-4">
              <GuestCard />
            </div>

            <div className="px-[18px] pb-2 pt-4 md:grid md:grid-cols-[1fr_320px] md:items-start md:gap-6">
              {/* calendar */}
              <div>
                <div className="mb-2.5 text-[11px] font-bold uppercase tracking-[0.07em] text-muted">Pick a date</div>
                {/* 14px between the arrows: each has a 44px tap area (`.btn-icon`), 7px past its 30px face (issue #1194). */}
                <div className="mb-2 flex items-center gap-[14px]">
                  <b className="text-sm font-semibold">{calendar.label}</b>
                  <span className="flex-1" />
                  {canPrev ? (
                    <AppLink
                      href={bookHref({ offering: sp.offering, date: prev.first, guests: hrefGuests })}
                      scroll={false}
                      aria-label="Previous month"
                      className="btn-icon"
                    >
                      ‹
                    </AppLink>
                  ) : (
                    // The INACTIVE month arrow: `btn-icon` fades it, the only thing telling it apart
                    // from the live `›` beside it (issue #484 part C; was faint text, #951).
                    <span className="btn-icon" aria-disabled="true">
                      ‹
                    </span>
                  )}
                  <AppLink
                    href={bookHref({ offering: sp.offering, date: next.first, guests: hrefGuests })}
                    scroll={false}
                    aria-label="Next month"
                    className="btn-icon"
                  >
                    ›
                  </AppLink>
                </div>
                <div className="grid grid-cols-7">
                  {DOW.map((d, i) => (
                    <span key={i} className="py-1 text-center text-[10px] font-bold text-muted">
                      {d}
                    </span>
                  ))}
                </div>
                <div className="grid grid-cols-7 gap-1">
                  {calendar.days.map((c, i) => {
                    if (c.state === "blank") return <span key={i} className="aspect-square" />;
                    const base = "flex aspect-square items-center justify-center rounded-box text-[13px] tabular-nums";
                    if (c.state === "avail")
                      return (
                        <AppLink
                          key={i}
                          href={bookHref({ offering: sp.offering, date: c.date, guests: hrefGuests })}
                          scroll={false}
                          spinner="none"
                          className={`${base} border border-ok-line bg-ok-bg font-semibold text-ok hover:border-ok`}
                        >
                          {c.day}
                        </AppLink>
                      );
                    // Inside the booking cutoff (DEC-193): the boats are free, the website can't
                    // sell them. A link, so the customer can open the day and see which times to
                    // call about; warn-tinted, so it never reads as Available.
                    if (c.state === "phone")
                      return (
                        <AppLink
                          key={i}
                          href={bookHref({ offering: sp.offering, date: c.date, guests: hrefGuests })}
                          scroll={false}
                          spinner="none"
                          data-day-state="phone"
                          className={`${base} border border-warn-line bg-warn-bg font-semibold text-warn hover:border-warn`}
                        >
                          {c.day}
                        </AppLink>
                      );
                    if (c.state === "selected")
                      return (
                        // eslint-disable-next-line muster/button-kind -- selected day in the date picker, not an action button (#1103)
                        <span key={i} className={`${base} border border-accent bg-accent font-bold text-white`}>
                          {c.day}
                        </span>
                      );
                    if (c.state === "soldout")
                      return (
                        <span key={i} className={`${base} text-muted line-through`}>
                          {c.day}
                        </span>
                      );
                    // Boats run that day and they're free — they're just too small for this
                    // party. Marked, not hidden, and marked DIFFERENTLY from sold out: hiding it
                    // is silent, and struck-through says "someone got there first" when the
                    // truth is "bring fewer people, or this trip isn't for you" (#715).
                    if (c.state === "toobig")
                      return (
                        <span
                          key={i}
                          className={`${base} border border-dashed border-line text-muted`}
                        >
                          {c.day}
                        </span>
                      );
                    return (
                      // `opacity-50` dropped with the token swap (#951): half-opacity
                      // muted lands back at ~2.7:1, which is the defect wearing a
                      // different class. A closed day is now plain muted — the states
                      // that mean something still carry a background, a strike or a
                      // dashed border, so nothing depends on this one being dimmer.
                      <span key={i} className={`${base} text-muted`}>
                        {c.day}
                      </span>
                    );
                  })}
                </div>
                <div className="mt-2.5 flex flex-wrap gap-x-3.5 gap-y-1 text-[11px] text-muted">
                  <span className="inline-flex items-center gap-1.5">
                    <i className={`${LEGEND_KEY} border-ok-line bg-ok-bg`} />
                    Available
                  </span>
                  {/* No "Selected" key. A customer who can't tell which day they just tapped is
                      not helped by a legend entry — the filled accent cell either reads as
                      selected on its own or the cell is wrong (operator, 2026-08-16). */}
                  <span className="inline-flex items-center gap-1.5">
                    <i className={`${LEGEND_KEY} border-line bg-bg`} />
                    Sold out
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <i className={`${LEGEND_KEY} border-dashed border-line bg-bg`} />
                    Too big for {guests}
                  </span>
                  {monthHasPhoneDay && (
                    <span className="inline-flex items-center gap-1.5">
                      <i className={`${LEGEND_KEY} border-warn-line bg-warn-bg`} />
                      Call to book
                    </span>
                  )}
                </div>
              </div>

              {/* time slots */}
              <div className="mt-5 md:mt-0">
                {selectedDate ? (
                  <>
                    <div className="mb-2.5 text-[11px] font-bold uppercase tracking-[0.07em] text-muted">
                      {formatShortDay(selectedDate)} — choose a start time
                    </div>
                    {rows.length === 0 && <Notice>No departures on this day.</Notice>}
                    {/* DEC-193. The first half is one template literal, not JSX text around `{…}`:
                        written that way the compiled output dropped the space after the date
                        ("Oct 4online"). */}
                    {/* `mb-2.5`, the rows' own spacing — the Notice carries no margin, so without
                        the wrapper it sat flush against the first row. */}
                    {phoneDay && (
                      <div className="mb-2.5">
                        <Notice>
                          {`Too late to book ${formatShortDay(selectedDate)} online. `}
                          <CallUsToBook phone={contactPhone} />.
                        </Notice>
                      </div>
                    )}
                    {rows.length > 0 && availRows.length === 0 && !phoneDay && (
                      <Notice>
                        Nothing on {formatShortDay(selectedDate)} takes {guests}. Try another day, or fewer guests.
                      </Notice>
                    )}
                    {rows.map((r) => {
                      const status = rowStatus(r);
                      const selected = selectedRow?.time === r.time;
                      const inner = (
                        <>
                          <span className="min-w-[74px] text-[15px] font-semibold tabular-nums">{shortClock(r.time)}</span>
                          <span className={`text-xs font-semibold ${status.cls}`}>{status.text}</span>
                          <span className="ml-auto font-mono text-sm font-semibold">{formatCents(r.priceCents)}</span>
                        </>
                      );
                      // Inside the booking cutoff (DEC-193): not a link, and NOT dimmed — the row
                      // carries an instruction, and halving the warn text's opacity would cost it
                      // the contrast #951 fixed.
                      if (r.phoneOnly)
                        return (
                          <div
                            key={r.time}
                            data-testid={`slot-${r.time}`}
                            className="mb-2.5 flex items-center gap-3 rounded-box border border-warn-line px-3.5 py-3"
                          >
                            {inner}
                          </div>
                        );
                      if (r.soldOut || !r.fits)
                        return (
                          <div
                            key={r.time}
                            data-testid={`slot-${r.time}`}
                            className={`mb-2.5 flex items-center gap-3 rounded-box border px-3.5 py-3 opacity-55 ${
                              r.soldOut ? "border-line" : "border-dashed border-line"
                            }`}
                          >
                            {inner}
                          </div>
                        );
                      return (
                        <AppLink
                          key={r.time}
                          data-testid={`slot-${r.time}`}
                          href={bookHref({ offering: sp.offering, date: selectedDate, time: r.time, guests: hrefGuests })}
                          scroll={false}
                          spinner="none"
                          className={`mb-2.5 flex items-center gap-3 px-3.5 py-3 ${tileLook(selected)}`}
                        >
                          {inner}
                        </AppLink>
                      );
                    })}
                  </>
                ) : (
                  <Notice>Pick an available date to see start times.</Notice>
                )}
              </div>
            </div>

            <Footer dateTimeLabel={dateTimeLabel} continueBase={continueBase} />
          </div>
        </BookingProvider>
      </Card>

    </main>
  );
}
