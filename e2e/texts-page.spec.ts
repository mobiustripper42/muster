/**
 * The texts page, `/dev/texts` (issue #1315): the texts Muster would have sent, drawn as messages,
 * and one button that runs the 15-minute check.
 *
 * The harness leaves Twilio unset and pins `CRON_SECRET` (`playwright.config.ts`), so every text a
 * tick writes goes to the log channel and onto the page. The closed gate (production, Twilio set)
 * cannot be reached from here, since the environment is set once per run; it is tested in Vitest
 * (`app/(public)/dev/texts/page.test.ts`, `app/lib/sms.test.ts`).
 *
 * **The list is never emptied.** It lives in the server's memory for the whole run, and resetting
 * the database does not touch it, so the page already holds texts other specs wrote. Each test finds
 * its own messages by a value only it produces (a booking code, a code for a crew member seeded
 * here), or counts the messages for a name before and after.
 *
 * **A message** is the innermost element on the page that holds every part asked for — so a test
 * says what a message carries, not how it is built.
 */
import type { Browser, Locator, Page } from "@playwright/test";
import { PostgresRepository } from "../src/adapters/postgres-repository.js";
import { waiverReminderBody } from "../src/checkin/reminders.js";
import { addDays, vesselDateOf } from "../src/config/tenant.js";
import { formatPhoneForDisplay } from "../src/customers/identity.js";
import { isIsoDateTime } from "../src/domain/iso-date.js";
import { TEST_DATABASE_URL } from "../db/reset-test.js";
import { fmtRunWhen } from "../app/lib/format.js";
import { checkNotice } from "../app/(public)/dev/texts/check-notice.js";
import {
  test,
  expect,
  bookingCodeFor,
  plantBookedReservation,
  plantTripLink,
  plantWaiverTemplate,
  readDevCode,
  resetAndSeed,
  seedCrewMember,
} from "./fixtures.js";

const CRON = { Authorization: `Bearer ${process.env.CRON_SECRET ?? "e2e-cron-secret"}` };
const PHONE = "+15555550142";

/** The innermost element holding every part. */
function messageWith(page: Page, ...parts: (string | RegExp)[]): Locator {
  const holding = (l: Locator) => parts.reduce((acc, p) => acc.filter({ hasText: p }), l);
  return holding(page.locator("body").locator("*")).filter({ hasNot: holding(page.locator("*")) });
}

/** A name, matched as a whole word and by case, so `Quint` does not match `quint@bb.test`. */
const asName = (name: string) => new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);

/** `fmtRunWhen` of any minute in [from, to] — a text's time is when the server wrote it. */
function timeBetween(from: number, to: number): RegExp {
  const shown = new Set<string>();
  for (let t = from - 60_000; t <= to + 60_000; t += 30_000) shown.add(fmtRunWhen(new Date(t).toISOString()));
  return new RegExp([...shown].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));
}

/**
 * A booking seven days out with its party still to sign: a tick texts the booker a waiver reminder
 * (`e2e/waiver-reminders.spec.ts`), to a phone and no crew member. Returns what that text will say,
 * once the tick has given the booking its code.
 */
async function plantReminder(customerName: string): Promise<{ text: (baseURL: string) => Promise<{ body: string; partyUrl: string }> }> {
  await plantWaiverTemplate({
    id: "wt-e2e",
    version: "brewboat-2026-v1",
    body: "I accept the risks.",
    effectiveFrom: "2026-01-01T05:00:00.000Z",
  });
  const date = addDays(vesselDateOf(new Date()), 7);
  await plantTripLink({ code: "TXPAGE07", date, time: "15:00" });
  await plantBookedReservation({
    id: "resv-texts-page",
    eventId: "evt-trip-TXPAGE07",
    customerName,
    partySize: 4,
    phone: PHONE,
  });
  return {
    text: async (baseURL) => {
      const partyUrl = `${baseURL}/b/${await bookingCodeFor(customerName)}/party`;
      return {
        partyUrl,
        body: waiverReminderBody({ customerName, covered: 0, of: 4, date, time: "15:00", partyUrl }),
      };
    },
  };
}

/** Ask for a sign-in code at `/crew` in a window of its own, and read it back. */
async function askForCode(browser: Browser, baseURL: string, email: string): Promise<string> {
  const ctx = await browser.newContext({ baseURL });
  const p = await ctx.newPage();
  try {
    await p.goto("/crew");
    await p.getByLabel(/sign in with your crew email/i).fill(email);
    await p.getByRole("button", { name: /email me a code/i }).click();
    await expect(p.getByText(/a 6-digit code is on its way/i)).toBeVisible();
    return await readDevCode(p, email);
  } finally {
    await ctx.close();
  }
}

/** A crew member seeded for this test alone, so a code request meets no other spec's cooldown. */
async function freshCrew(tag: string): Promise<string> {
  const id = `crew-texts-${tag}-${Date.now().toString(36)}`;
  const email = `${id}@bb.test`;
  await seedCrewMember({ id, name: `Texts ${tag}`, email });
  return email;
}

/** The names of the crew members a tick asked, by the asks it wrote at or after `since`. */
async function askedSince(since: string): Promise<string[]> {
  const repo = PostgresRepository.fromConnectionString(TEST_DATABASE_URL);
  try {
    const crew = new Map((await repo.listCrewMembers()).map((c) => [String(c.id), c.name]));
    const ids = new Set(
      (await repo.listAllAsks()).filter((a) => a.sentAt >= since).map((a) => String(a.crewMemberId)),
    );
    return [...ids].map((id) => crew.get(id)!).filter(Boolean);
  } finally {
    await repo.close();
  }
}

async function crewNames(): Promise<string[]> {
  const repo = PostgresRepository.fromConnectionString(TEST_DATABASE_URL);
  try {
    return (await repo.listCrewMembers()).map((c) => c.name);
  } finally {
    await repo.close();
  }
}

/** How many messages on the page name each of `names`. */
async function countsFor(page: Page, names: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const name of names) out.set(name, await messageWith(page, asName(name)).count());
  return out;
}

test.describe("the texts page", () => {
  test.beforeEach(async () => {
    await resetAndSeed("crew"); // vessel-hops, and crew with an open shift a week out
  });

  test("AC1: a text the check wrote shows as one message, with its recipient, its time and its text", async ({
    page,
    request,
    baseURL,
  }) => {
    const reminder = await plantReminder("Amy Nowak");
    const from = Date.now();
    expect((await request.get("/api/cron/tick", { headers: CRON })).ok()).toBe(true);
    const to = Date.now();
    const { body, partyUrl } = await reminder.text(baseURL!);

    await page.goto("/dev/texts");
    const message = messageWith(page, partyUrl, formatPhoneForDisplay(PHONE));
    await expect(message).toHaveCount(1);
    await expect(message).toContainText(body);
    await expect(message).toContainText(timeBetween(from, to));
  });

  test("AC1: the page draws the newest message first", async ({ page, browser, baseURL }) => {
    const first = await freshCrew("older");
    const second = await freshCrew("newer");
    const firstCode = await askForCode(browser, baseURL!, first);
    const secondCode = await askForCode(browser, baseURL!, second);

    await page.goto("/dev/texts");
    const older = messageWith(page, first, firstCode);
    const newer = messageWith(page, second, secondCode);
    await expect(older).toHaveCount(1);
    await expect(newer).toHaveCount(1);
    const olderTop = (await older.boundingBox())!.y;
    const newerTop = (await newer.boundingBox())!.y;
    expect(newerTop).toBeLessThan(olderTop);
  });

  test("AC2: a text to a crew member shows that crew member's name", async ({ page, request }) => {
    // The at-risk seed leaves a stalled shift the tick works, asking crew (`db/seed-atrisk-dev.ts`).
    await resetAndSeed("atrisk");
    const names = await crewNames();
    await page.goto("/dev/texts");
    const before = await countsFor(page, names);

    const since = new Date().toISOString();
    expect((await request.get("/api/cron/tick", { headers: CRON })).ok()).toBe(true);
    const asked = await askedSince(since);
    expect(asked.length, "the crew seed's tick asks somebody").toBeGreaterThan(0);

    await page.reload();
    // One message per crew member per tick (`src/adapters/forward-asks.ts`).
    for (const name of asked) {
      await expect(messageWith(page, asName(name)), name).toHaveCount(before.get(name)! + 1);
    }
  });

  test("AC2: a text to someone who is not crew shows their phone number", async ({ page, request, baseURL }) => {
    const reminder = await plantReminder("Bea Ortiz");
    expect((await request.get("/api/cron/tick", { headers: CRON })).ok()).toBe(true);
    const { partyUrl } = await reminder.text(baseURL!);

    await page.goto("/dev/texts");
    await expect(messageWith(page, partyUrl, formatPhoneForDisplay(PHONE))).toHaveCount(1);
  });

  test("AC3: a link in a text is a link to that address, and it opens in the same window", async ({
    page,
    request,
    baseURL,
  }) => {
    const reminder = await plantReminder("Cal Ruiz");
    expect((await request.get("/api/cron/tick", { headers: CRON })).ok()).toBe(true);
    const { partyUrl } = await reminder.text(baseURL!);

    await page.goto("/dev/texts");
    const link = messageWith(page, partyUrl, formatPhoneForDisplay(PHONE)).getByRole("link", { name: partyUrl });
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute("href", partyUrl);

    const windows = page.context().pages().length;
    await link.click();
    await page.waitForURL(partyUrl);
    expect(page.context().pages()).toHaveLength(windows);
  });

  test("AC4: a sign-in code shows with the email it was for", async ({ page, browser, baseURL }) => {
    const email = await freshCrew("code");
    const code = await askForCode(browser, baseURL!, email);

    await page.goto("/dev/texts");
    await expect(messageWith(page, email, code)).toHaveCount(1);
  });

  test("AC5: a code asked for while the page is open appears with no reload and no navigation", async ({
    page,
    browser,
    baseURL,
  }) => {
    const email = await freshCrew("live");
    await page.goto("/dev/texts");
    await page.evaluate(() => {
      (window as unknown as { __stillHere: boolean }).__stillHere = true;
    });

    const code = await askForCode(browser, baseURL!, email);

    await expect(messageWith(page, email, code)).toHaveCount(1);
    expect(await page.evaluate(() => (window as unknown as { __stillHere?: boolean }).__stillHere)).toBe(true);
    // `router.refresh()` rewrites the history entry to the same address on each re-read, which
    // Playwright reports as a navigation with no document load; what must hold is the address.
    expect(new URL(page.url()).pathname).toBe("/dev/texts");
  });

  test("AC6: the button runs the check once and the texts it wrote show on the page", async ({ page, baseURL }) => {
    const reminder = await plantReminder("Dee Park");
    const names = await crewNames();
    await page.goto("/dev/texts");
    // An ask carries the plain crew link, `<base>/crew` (`src/adapters/log-channel.ts`), and nothing
    // after it; the same tick can write the same person another text, such as an admin alert linking
    // `<base>/admin/at-risk`, so the count is of the messages that name them AND carry that link.
    const askLink = new RegExp(`${`${baseURL}/crew`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![/\\w])`);
    const asksTo = (name: string) => messageWith(page, asName(name), askLink);
    const before = new Map<string, number>();
    for (const name of names) before.set(name, await asksTo(name).count());
    const button = page.getByRole("button", { name: /run the 15-minute check/i });
    await expect(button).toBeVisible();

    const since = new Date().toISOString();
    await button.click();
    await page.waitForURL(/\/dev\/texts\?check=ran&at=/);
    const at = new URL(page.url()).searchParams.get("at");
    expect(isIsoDateTime(at)).toBe(true);

    const { partyUrl, body } = await reminder.text(baseURL!);
    const message = messageWith(page, partyUrl, formatPhoneForDisplay(PHONE));
    await expect(message).toHaveCount(1);
    await expect(message).toContainText(body);
    for (const name of await askedSince(since)) {
      await expect(asksTo(name), name).toHaveCount(before.get(name)! + 1);
    }
  });

  test("AC9: the page shows the notice checkNotice gives for its address", async ({ page }) => {
    const at = new Date().toISOString();
    for (const [check, query] of [
      ["ran", `check=ran&at=${encodeURIComponent(at)}`],
      ["no_secret", "check=no_secret"],
      ["failed", "check=failed"],
    ] as const) {
      const line = checkNotice(check, check === "ran" ? at : undefined);
      expect(line, check).not.toBeNull();
      await page.goto(`/dev/texts?${query}`);
      await expect(page.getByText(line!), check).toBeVisible();
    }
  });

  test("AC9: an address with no known check shows none of the notices", async ({ page }) => {
    const lines = [checkNotice("no_secret", undefined), checkNotice("failed", undefined)];
    expect(lines).not.toContain(null);
    for (const query of ["check=nope", "check=ran&at=yesterday", ""]) {
      await page.goto(`/dev/texts?${query}`);
      await expect(page.getByRole("button", { name: /run the 15-minute check/i }), query).toBeVisible();
      for (const line of lines) await expect(page.getByText(line!), query).toHaveCount(0);
    }
  });
});
