import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PostgresRepository } from "@core/adapters/postgres-repository.js";
import TextsPage from "./page";

/**
 * The texts page's closed gate (issue #1315, AC7). The Playwright harness sets its environment once
 * for the whole run (`playwright.config.ts`), so no spec can set Twilio or turn production on; the
 * page's default export is called here instead. The gate's own cases are on `textsPageOpen()` in
 * `app/lib/sms.test.ts`; this is one open case and one closed case through the page.
 *
 * The page looks up crew names as it draws. The repository is spied to answer with none, so the open
 * case reaches no database.
 */

const ENV_VARS = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_MESSAGING_SERVICE_SID",
  "TWILIO_FROM",
  "VERCEL_ENV",
  "NODE_ENV",
] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const v of ENV_VARS) {
    saved.set(v, process.env[v]);
    delete process.env[v];
  }
  vi.spyOn(PostgresRepository.prototype, "listCrewMembers").mockResolvedValue([]);
});

afterEach(() => {
  for (const [v, was] of saved) {
    if (was === undefined) delete process.env[v];
    else process.env[v] = was;
  }
  saved.clear();
  vi.restoreAllMocks();
});

type Props = Parameters<typeof TextsPage>[0];
const props = { searchParams: Promise.resolve({}) } as Props;

/** What the page did: drew something, or answered Not Found. */
async function load(): Promise<"drawn" | "not_found"> {
  try {
    await TextsPage(props);
    return "drawn";
  } catch (e) {
    if ((e as { digest?: unknown }).digest === "NEXT_HTTP_ERROR_FALLBACK;404") return "not_found";
    throw e;
  }
}

describe("/dev/texts", () => {
  it("AC7: with Twilio set, the page is Not Found", async () => {
    process.env.TWILIO_ACCOUNT_SID = "AC_test";
    process.env.TWILIO_AUTH_TOKEN = "tok_test";
    process.env.TWILIO_MESSAGING_SERVICE_SID = "MG_test";

    expect(await load()).toBe("not_found");
  });

  it("AC7: with the page open, it draws rather than answering Not Found", async () => {
    // Passes against the stub; its partner is the closed case above.
    expect(await load()).toBe("drawn");
  });
});
