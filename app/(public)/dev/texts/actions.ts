"use server";

import { notFound, redirect } from "next/navigation";
import { textsPageOpen } from "../../../lib/sms";
import { logSwallowed } from "../../../lib/swallowed";
import { GET as tick } from "../../../api/cron/tick/route";
import type { CheckCode } from "./check-notice";

/**
 * The texts page's one button (issue #1315): run the 15-minute check, the one the hosted cron runs.
 * It calls the tick route's own `GET` inside the server, with the cron secret from the environment,
 * so it is the same check with no network call. The page says what happened by the code in its
 * address (DEC-147); `check-notice.ts` turns the code into a line.
 *
 * Not Found when the page is closed (production, or Twilio set): the button would otherwise send
 * real texts. `redirect()` throws by design, so it sits outside the `try`.
 */
export async function runCheckNow(): Promise<void> {
  if (!textsPageOpen()) notFound();

  const secret = process.env.CRON_SECRET;
  if (!secret) redirect(landing("no_secret"));

  let check: CheckCode;
  try {
    const res = await tick(
      new Request("http://localhost/api/cron/tick", { headers: { authorization: `Bearer ${secret}` } }),
    );
    check = res.status === 200 ? "ran" : "failed";
  } catch (e) {
    logSwallowed("dev/texts:runCheckNow", e, "the 15-minute check did not run");
    check = "failed";
  }

  redirect(landing(check));
}

/** Where the press sends the browser: the page, with the code, and for a run the time it ran. */
function landing(check: CheckCode): string {
  return check === "ran"
    ? `/dev/texts?check=ran&at=${encodeURIComponent(new Date().toISOString())}`
    : `/dev/texts?check=${check}`;
}
