import { isIsoDateTime } from "@core/domain/iso-date.js";
import { vesselClockOf } from "@core/config/tenant.js";
import { errCopyFor } from "../../../lib/err-copy";
import { fmt12 } from "../../../lib/format";

/**
 * What the texts page says after a press (issue #1315, DEC-147). The address carries a code, and for
 * a run its time, never a sentence; this is the one home of the codes and of the line each shows.
 * Beside the action as `app/(public)/p/[token]/refusal.ts` sits beside its action, because a
 * `"use server"` file may export only async functions.
 */
export type CheckCode = "ran" | "no_secret" | "failed";

const REFUSED: Record<Exclude<CheckCode, "ran">, string> = {
  no_secret: "The check did not run. CRON_SECRET is missing from .env.local.",
  failed: "The check did not run. It hit an error, and the terminal shows it.",
};

/** The line for `?check=…&at=…`, or null for any other address, and for a run whose `at` is not a time. */
export function checkNotice(check: string | undefined, at: string | undefined): string | null {
  if (check === "ran") {
    return isIsoDateTime(at) ? `The check ran at ${fmt12(vesselClockOf(new Date(at)))}.` : null;
  }
  return errCopyFor(REFUSED, check);
}
