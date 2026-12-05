import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import type { WrittenText } from "@core/adapters/log-channel.js";
import { formatPhoneForDisplay, type CanonicalPhone } from "@core/customers/identity.js";
import { AppLink } from "../../../../components/ui/app-link";
import { AutoRefresh } from "../../../../components/ui/auto-refresh";
import { ChatBubble } from "../../../../components/ui/chat-bubble";
import { Notice } from "../../../../components/ui/notice";
import { Shell } from "../../../../components/ui/shell";
import { SubmitButton } from "../../../../components/ui/submit-button";
import { fmtRunWhen } from "../../../lib/format";
import { keptTexts, TEXTS_REFRESH_SECONDS } from "../../../lib/kept-texts";
import { pageMetadata } from "../../../lib/page-names";
import { getRepo } from "../../../lib/repo";
import { textsPageOpen } from "../../../lib/sms";
import { runCheckNow } from "./actions";
import { checkNotice } from "./check-notice";

export const metadata = pageMetadata("/dev/texts");

export const dynamic = "force-dynamic";

/**
 * The texts Muster would have sent, newest first, and one button that runs the 15-minute check
 * (issue #1315). For a demo: with Twilio not set every text is written to the terminal, and this
 * shows the same texts as messages. No sign-in, only the gate (`textsPageOpen`): the demo reads a
 * sign-in code off this page before anyone is signed in, the way `/crew/dev-code` hands codes out.
 *
 * The list holds only what the text carried, so crew names are looked up here, as the page draws.
 */

/** Who a text was for: a crew member's name, else the number. A sign-in code is to the email. */
function senderLine(t: WrittenText, names: Map<string, string>): string {
  if (t.kind === "sign_in_code") return `Email to ${t.to.email ?? ""}`;
  const name = t.to.crewMemberId === undefined ? undefined : names.get(String(t.to.crewMemberId));
  if (name) return `To ${name}`;
  return `To ${t.to.phone ? formatPhoneForDisplay(t.to.phone as CanonicalPhone) : (t.to.email ?? "")}`;
}

/** The text, with each address in it a link that opens in the same window. */
function withLinks(text: string): ReactNode[] {
  return text.split(/(https?:\/\/\S+)/).map((part, i) =>
    i % 2 === 1 ? (
      <AppLink key={i} href={part} spinner="none" className="underline">
        {part}
      </AppLink>
    ) : (
      part
    ),
  );
}

export default async function TextsPage({
  searchParams,
}: {
  searchParams: Promise<{ check?: string; at?: string }>;
}) {
  if (!textsPageOpen()) notFound();
  const sp = await searchParams;
  const notice = checkNotice(sp.check, sp.at);

  const names = new Map((await getRepo().listCrewMembers()).map((c) => [String(c.id), c.name]));
  // Keyed by place in the oldest-first list, so a new text does not renumber the ones already drawn
  // until the list is full; from then on each new text shifts every key by one. A bubble holds no state.
  const texts = keptTexts().map((t, n) => ({ t, n })).reverse();

  return (
    <Shell>
      <AutoRefresh seconds={TEXTS_REFRESH_SECONDS} />
      <h1 className="text-xl font-semibold text-ink">Texts</h1>
      <p className="text-sm text-muted">Every text Muster sends, newest first.</p>
      <form action={runCheckNow}>
        <SubmitButton className="btn-primary">
          Run the 15-minute check
        </SubmitButton>
      </form>
      {notice && <Notice tone={sp.check === "ran" ? "ok" : "bad"}>{notice}</Notice>}
      {texts.length === 0 ? (
        <Notice>No texts yet.</Notice>
      ) : (
        <div className="flex flex-col gap-2">
          {texts.map(({ t, n }) => (
            <ChatBubble key={n} mine={false} priority={false} sender={senderLine(t, names)} at={fmtRunWhen(t.at)}>
              {withLinks(t.text)}
            </ChatBubble>
          ))}
        </div>
      )}
    </Shell>
  );
}
