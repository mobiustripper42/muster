import { AppLink } from "../../../../components/ui/app-link";
import { buildOperatorThreads, type OperatorThreadsView } from "@core/admin/operator-threads.js";
import { Notice } from "../../../../components/ui/notice";
import { Shell } from "../../../../components/ui/shell";
import { AdminSignedOut } from "../../../../components/admin/admin-signed-out";
import { readSubject } from "../../../lib/auth";
import { getRepo } from "../../../lib/repo";
import { ADMIN_LOG_HINT, logSwallowed } from "../../../lib/swallowed";
import { TENANT_ID } from "../../../lib/tenant";
import { messagingEnabled } from "../../../lib/flags";
import { notFound } from "next/navigation";
import { Card } from "../../../../components/ui/card";
import { Breadcrumb } from "../../../../components/admin/breadcrumb";
import { pageMetadata } from "../../../lib/page-names";

export const metadata = pageMetadata("/admin/messages");

/**
 * Operator messaging (#118, artifact §10) — every thread the operator can read or
 * post to. All-staff + today's cohort lead (the broadcast doors); the rest, by
 * recency, is the cross-visibility worklist (shift threads + crew DMs, DEC-052). A
 * deliberate PULL surface (DEC-042): no unread badge — the operator watches, they
 * aren't rung (DEC-072). Force-dynamic; live on every load.
 */

export const dynamic = "force-dynamic";

export default async function AdminMessages() {
  if (!messagingEnabled()) notFound(); // messaging disabled (#389) — route is dark
  const subject = await readSubject();
  if (!subject || subject.kind !== "admin")
    return <AdminSignedOut subject={subject} />;

  let view: OperatorThreadsView;
  try {
    view = await buildOperatorThreads(getRepo(), TENANT_ID, new Date());
  } catch (e) {
    logSwallowed("admin/messages", e, "the operator thread list did not build");
    return (
      <Shell>
        <Notice tone="bad">Couldn’t reach messages right now. {ADMIN_LOG_HINT}</Notice>
      </Shell>
    );
  }

  return (
    <Shell>
      <header className="flex flex-col gap-1">
        <Breadcrumb route="/admin/messages" />
        <h1 className="text-lg font-semibold text-ink">Messages</h1>
      </header>
      <section className="flex flex-col gap-2">
        {view.threads.map((t) => (
          <Card
            key={t.threadId}
            href={`/admin/messages/${t.threadId}`}
            spinner="overlay"
            as={AppLink} className="relative flex min-w-0 flex-col"
          >
            <span className="truncate font-semibold text-ink">{t.title}</span>
            <span className="truncate text-sm text-muted">
              {t.preview ? `${t.preview.senderLabel}: ${t.preview.body}` : "No messages yet"}
            </span>
          </Card>
        ))}
      </section>
    </Shell>
  );
}

