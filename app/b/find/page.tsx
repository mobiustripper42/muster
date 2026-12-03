/**
 * "Lost your booking link?" (12.7, issue #460) — the public recovery form.
 *
 * **Why this route sits at `/b/find`, beside `/b/[code]`:** it is the same surface from the
 * customer's point of view, and Next resolves a static segment before a dynamic one, so `find`
 * can never be read as a booking code. `normalizeBookingCode` would reject it anyway (it isn't
 * 14 characters), but relying on that would mean this page's existence depended on a validator
 * in another module. There is an e2e that pins both directions.
 *
 * **The page never renders a link, and never says whether anything matched.** Submitting always
 * lands on the same confirmation. That is not politeness — a form that says "no booking with that
 * email" tells a stranger who has booked with this operator, and one that varies its wording does
 * the same thing more quietly. `recoverBookingLink` returns `void` so this page has nothing to
 * branch on even by accident.
 *
 * No client JS: a plain server-action form, per DEC-026.
 */
import { readContactPhone } from "@core/reservations/contact-phone.js";
import { AtContactPhone } from "../../../components/checkout/at-contact-phone";
import { getRepo } from "../../lib/repo";
import { AppLink } from "../../../components/ui/app-link";
import { Notice } from "../../../components/ui/notice";
import { SubmitButton } from "../../../components/ui/submit-button";
import { requestBookingLink } from "./actions";
import { Field } from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import { Card } from "../../../components/ui/card";
import { pageMetadata } from "../../lib/page-names";

export const metadata = pageMetadata("/b/find");

export const dynamic = "force-dynamic";

export default async function FindBookingPage({
  searchParams,
}: {
  searchParams: Promise<{ sent?: string }>;
}) {
  const { sent } = await searchParams;
  // The confirmation's first database read, on a page that must not fail and must not vary by
  // whether anything matched: `readContactPhone` never throws, and the number is the same for
  // every visitor. Read only on the branch that shows it.
  const contactPhone = sent === "1" ? await readContactPhone(getRepo()) : null;

  return (
    <main className="mx-auto max-w-lg px-3 py-8 sm:px-4 sm:py-12">
      <Card pad="none" className="overflow-hidden">
        <div className="border-b border-line bg-gradient-to-br from-accent/10 to-transparent px-5 py-4">
          <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-muted">
            Find your booking
          </span>
          <h1 className="mt-1.5 text-[19px] font-semibold">Lost your link?</h1>
        </div>

        <div className="px-5 py-5">
          {sent === "1" ? (
            // The SAME message whether or not anything matched. Deliberately says "if we find" —
            // it does not claim a booking exists, and it does not claim one doesn't.
            <>
              <Notice tone="ok">
                Thanks — if we find a booking that matches, we&rsquo;ll text and email your link to
                the contact details we have on file. It should arrive in a minute or two.
              </Notice>
              <p className="mt-4 text-[12.5px] text-muted">
                Didn&rsquo;t get your link? Check the details you entered match the ones you booked
                with, or give us a call
                <AtContactPhone phone={contactPhone} />
                {" and we’ll sort it out."}
              </p>
            </>
          ) : (
            <>
              <p className="mb-4 text-[13px] text-muted">
                Enter the email or phone number you booked with and we&rsquo;ll send your booking
                link back to you. We only ever send it to the contact details already on the
                booking.
              </p>
              <form action={requestBookingLink} className="flex flex-col gap-3">
                <Field label="Email or phone" htmlFor="find-contact">
                  <Input
                    id="find-contact"
                    name="contact"
                    required
                    autoComplete="email"
                    placeholder="you@example.com or (216) 555-0148"
                    className="w-full"
                  />
                </Field>
                <Field label="Last name" htmlFor="find-last-name">
                  {/* No placeholder (operator, 2026-08-15). The contact field's placeholder earns
                      its place by showing two accepted FORMATS; a specimen surname teaches
                      nothing and reads as a value already filled in. */}
                  <Input
                    id="find-last-name"
                    name="lastName"
                    required
                    autoComplete="family-name"
                    className="w-full"
                  />
                </Field>
                <SubmitButton className="btn-primary min-h-[44px]">
                  Send me my link
                </SubmitButton>
              </form>
            </>
          )}

          <p className="mt-5 border-t border-line-soft pt-4 text-[12.5px] text-muted">
            Haven&rsquo;t booked yet?{" "}
            <AppLink href="/book" className="text-accent">
              See what&rsquo;s available
            </AppLink>
            .
          </p>
        </div>
      </Card>
    </main>
  );
}
