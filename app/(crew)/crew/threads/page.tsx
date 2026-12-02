import { AppLink } from "../../../../components/ui/app-link";
import { CrewHeader } from "../../../../components/crew/crew-header";
import { buildThreadList, type ThreadListView } from "@core/crewapp/thread-list.js";
import { asId } from "@core/domain/ids.js";
import { Notice } from "../../../../components/ui/notice";
import { Shell } from "../../../../components/ui/shell";
import { readSubject } from "../../../lib/auth";
import { getRepo } from "../../../lib/repo";
import { CREW_UNAVAILABLE, logSwallowed } from "../../../lib/swallowed";
import { TENANT_ID } from "../../../lib/tenant";
import { messagingEnabled } from "../../../lib/flags";
import { notFound, redirect } from "next/navigation";
import { Card } from "../../../../components/ui/card";
import { pageMetadata } from "../../../lib/page-names";

export const metadata = pageMetadata("/crew/threads");

/**
 * Crew messaging — the thread list (SPEC §2.6 / artifact §10, #117). Insultingly
 * small: cohort (today), your shift(s), all-staff, your DMs, each with an unread
 * count. Refresh-to-see-new — a server render on navigation, no live socket
 * (DEC-045). The unread pill is a calm accent, never an alarm color (§2.5).
 */
export default async function ThreadsPage() {
  if (!messagingEnabled()) notFound(); // messaging disabled (#389) — route is dark
  const subject = await readSubject();
  if (!subject || subject.kind !== "crew") redirect("/crew"); // /crew owns the login UI

  let view: ThreadListView;
  try {
    view = await buildThreadList(getRepo(), asId<"CrewMemberId">(subject.id), TENANT_ID, new Date());
  } catch (e) {
    logSwallowed("crew/threads", e, "the thread list did not build");
    return (
      <Shell>
        <CrewHeader title="Messages" back={{ href: "/crew", label: "My shifts" }} current="/crew/threads" />
        <Notice>{CREW_UNAVAILABLE}</Notice>
      </Shell>
    );
  }

  return (
    <Shell>
      <CrewHeader title="Messages" back={{ href: "/crew", label: "My shifts" }} current="/crew/threads" />
      <section className="flex flex-col gap-2">
        {view.threads.map((t) => (
          <Card
            key={t.threadId}
            href={`/crew/threads/${t.threadId}`}
            prefetch={false}
            spinner="overlay"
            as={AppLink} className="relative flex items-center justify-between gap-3"
          >
            <span className="flex min-w-0 flex-col">
              <span className="truncate font-semibold text-ink">{t.title}</span>
              <span className="truncate text-sm text-muted">
                {t.preview
                  ? `${t.preview.senderLabel}: ${t.preview.body}`
                  : "No messages yet"}
              </span>
            </span>
            {t.unread > 0 && (
              <span
                // eslint-disable-next-line muster/button-kind, muster/pill -- unread count: not an action button (#1103), and a number on a filled bubble, which as a Badge would read as a state (issue #484)
                className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-xs font-bold text-white"
                aria-label={`${t.unread} unread`}
              >
                {t.unread}
              </span>
            )}
          </Card>
        ))}
      </section>
    </Shell>
  );
}

