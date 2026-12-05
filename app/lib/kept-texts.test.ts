import { randomInt, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WrittenText } from "@core/adapters/log-channel.js";
import { asId } from "@core/domain/ids.js";
import { echoLoginCodeForDev } from "./auth-delivery";
import { KEPT_TEXTS_MAX, keepText, keptTexts } from "./kept-texts";

/**
 * The texts page's list (issue #1315), and the sign-in code it also holds.
 *
 * **Nothing resets the list.** It lives on `globalThis` for the life of the process, so every test
 * here reads what was added by its own act, found by a value no other test uses, and never assumes
 * the list started empty. "Holds one entry" is one new entry; "is empty" is no new entry.
 */

const GATE_VARS = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_MESSAGING_SERVICE_SID",
  "TWILIO_FROM",
  "VERCEL_ENV",
  "NODE_ENV",
] as const;

const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const v of GATE_VARS) {
    saved.set(v, process.env[v]);
    delete process.env[v];
  }
  // The code echo writes a console line on every call; it is not what these tests read.
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  for (const [v, was] of saved) {
    if (was === undefined) delete process.env[v];
    else process.env[v] = was;
  }
  saved.clear();
  vi.restoreAllMocks();
});

let n = 0;
/** A text no other test kept. */
const written = (): WrittenText => {
  n += 1;
  return {
    kind: "ask",
    to: { crewMemberId: asId<"CrewMemberId">(`crew-kept-${n}`), phone: "+15555550100" },
    text: `kept text ${n} ${randomUUID()}`,
    at: new Date(Date.UTC(2026, 11, 4, 12, 0, n)).toISOString(),
  };
};

describe("the kept texts", () => {
  it("AC1: keptTexts returns what was kept, oldest first", () => {
    const a = written();
    const b = written();
    keepText(a);
    keepText(b);

    expect(keptTexts().slice(-2)).toEqual([a, b]);
  });

  it("AC1: keptTexts holds at most KEPT_TEXTS_MAX, dropping the oldest", () => {
    const entries = Array.from({ length: KEPT_TEXTS_MAX + 1 }, written);
    for (const e of entries) keepText(e);

    const list = keptTexts();
    expect(list.at(-1)).toEqual(entries.at(-1));
    expect(list).toHaveLength(KEPT_TEXTS_MAX);
    expect(list).toEqual(entries.slice(1));
  });
});

describe("the sign-in code on the texts page", () => {
  const delivery = (email: string) => ({
    crewMemberId: "crew-riley",
    email,
    name: "Riley Chen",
    code: String(randomInt(100000, 1000000)),
  });
  const keptFor = (email: string) => keptTexts().filter((t) => t.to.email === email);

  it("AC4: a code asked for while the page is open is kept as a sign_in_code entry for that email, carrying the code", () => {
    const email = `riley.${randomUUID()}@example.com`;
    const d = delivery(email);
    const before = Date.now();
    echoLoginCodeForDev(d);
    const after = Date.now();

    const kept = keptFor(email);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.kind).toBe("sign_in_code");
    expect(kept[0]!.to.email).toBe(email);
    expect(kept[0]!.text).toContain(d.code);
    const at = Date.parse(kept[0]!.at);
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(after + 1000);
  });

  it("AC7: with Twilio set, a code asked for is not kept", () => {
    // Passes against the stub; its partner is the AC4 test above.
    process.env.TWILIO_ACCOUNT_SID = "AC_test";
    process.env.TWILIO_AUTH_TOKEN = "tok_test";
    process.env.TWILIO_FROM = "+15555550000";
    const email = `riley.${randomUUID()}@example.com`;
    echoLoginCodeForDev(delivery(email));

    expect(keptFor(email)).toEqual([]);
  });
});
