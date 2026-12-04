import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isIsoDateTime } from "@core/domain/iso-date.js";
import { GET } from "../../../api/cron/tick/route";
import { runCheckNow } from "./actions";

/**
 * The texts page's button (issue #1315): one press runs the 15-minute check by calling the tick
 * route's own `GET` inside the server, with the cron secret from the environment, then says what
 * happened in the address as a code (DEC-147).
 *
 * The route is mocked: what is checked is what the action hands it and what it does with the
 * answer. The check itself is the route's, tested where it lives.
 *
 * `redirect()` and `notFound()` throw by design; `outcome` reads which one, and where to.
 */
vi.mock("../../../api/cron/tick/route", () => ({ GET: vi.fn() }));

const tickGet = vi.mocked(GET);

const ENV_VARS = [
  "CRON_SECRET",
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
  tickGet.mockReset();
  // A throwing check is logged on its way to `check=failed`; the line is not what is tested.
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const [v, was] of saved) {
    if (was === undefined) delete process.env[v];
    else process.env[v] = was;
  }
  saved.clear();
  vi.restoreAllMocks();
});

type Outcome = { redirect: URL } | { notFound: true } | { returned: true };

async function outcome(press: () => Promise<void>): Promise<Outcome> {
  try {
    await press();
    return { returned: true };
  } catch (e) {
    const digest = (e as { digest?: unknown }).digest;
    if (typeof digest === "string" && digest.startsWith("NEXT_REDIRECT;")) {
      return { redirect: new URL(digest.split(";").slice(2, -2).join(";"), "http://muster.test") };
    }
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") return { notFound: true };
    throw e;
  }
}

/** Where the press sent the browser, as `/dev/texts?check=…`, or what it did instead. */
async function landing(): Promise<{ path: string; check: string | null; at: string | null } | Outcome> {
  const o = await outcome(runCheckNow);
  if (!("redirect" in o)) return o;
  return {
    path: o.redirect.pathname,
    check: o.redirect.searchParams.get("check"),
    at: o.redirect.searchParams.get("at"),
  };
}

describe("runCheckNow", () => {
  it("AC6: a press calls the tick route's GET once, with the cron secret as a bearer token", async () => {
    process.env.CRON_SECRET = "s3cret-e2e";
    tickGet.mockResolvedValue(new Response("{}", { status: 200 }) as never);

    await outcome(runCheckNow);

    expect(tickGet).toHaveBeenCalledTimes(1);
    const req = tickGet.mock.calls[0]![0] as Request;
    expect(req.headers.get("authorization")).toBe("Bearer s3cret-e2e");
  });

  it("AC6: after a 200 it lands on /dev/texts?check=ran with the time it ran", async () => {
    process.env.CRON_SECRET = "s3cret-e2e";
    tickGet.mockResolvedValue(new Response("{}", { status: 200 }) as never);

    const before = Date.now();
    const l = await landing();
    const after = Date.now();

    expect(l).toMatchObject({ path: "/dev/texts", check: "ran" });
    const at = (l as { at: string | null }).at;
    expect(isIsoDateTime(at)).toBe(true);
    expect(Date.parse(at!)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(at!)).toBeLessThanOrEqual(after + 1000);
  });

  it("AC9: with no CRON_SECRET, the tick route is not called and it lands on check=no_secret", async () => {
    tickGet.mockResolvedValue(new Response("{}", { status: 200 }) as never);

    const l = await landing();

    expect(l).toEqual({ path: "/dev/texts", check: "no_secret", at: null });
    expect(tickGet).not.toHaveBeenCalled();
  });

  it("AC9: an answer other than 200 lands on check=failed", async () => {
    process.env.CRON_SECRET = "s3cret-e2e";
    for (const status of [401, 500]) {
      tickGet.mockResolvedValueOnce(new Response("no", { status }) as never);
      expect(await landing(), String(status)).toEqual({ path: "/dev/texts", check: "failed", at: null });
    }
  });

  it("AC9: a GET that throws lands on check=failed", async () => {
    process.env.CRON_SECRET = "s3cret-e2e";
    tickGet.mockRejectedValue(new Error("the database is down"));

    expect(await landing()).toEqual({ path: "/dev/texts", check: "failed", at: null });
  });

  it("AC7: on a production deploy it answers Not Found and never calls the tick route", async () => {
    process.env.VERCEL_ENV = "production";
    process.env.CRON_SECRET = "s3cret-e2e";
    tickGet.mockResolvedValue(new Response("{}", { status: 200 }) as never);

    expect(await outcome(runCheckNow)).toEqual({ notFound: true });
    expect(tickGet).not.toHaveBeenCalled();
  });
});
