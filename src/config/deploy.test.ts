import { afterEach, describe, expect, it, vi } from "vitest";
import { buildEnvironment, type BuildEnvironment } from "./deploy.js";

/**
 * Which build this is (issue #502) — the one home the root layout's `TITLE` and its title
 * template both read. Vercel sets `NODE_ENV=production` on a preview too, so `NODE_ENV` alone
 * cannot tell a preview from production; `VERCEL_ENV` does. Read when called, so each case sets
 * the env before the call rather than before the import. An empty `VERCEL_ENV` stands for unset.
 */
describe("buildEnvironment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each<[string, string, string, BuildEnvironment]>([
    ["a local dev build", "development", "", "development"],
    ["a dev build, even with VERCEL_ENV at preview", "development", "preview", "development"],
    ["a Vercel preview, where NODE_ENV is production", "production", "preview", "preview"],
    ["a Vercel production build", "production", "production", "production"],
    ["a self-hosted production build with no VERCEL_ENV", "production", "", "production"],
  ])("AC4: %s (NODE_ENV=%s, VERCEL_ENV=%s) is %s", (_case, nodeEnv, vercelEnv, expected) => {
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("VERCEL_ENV", vercelEnv);
    expect(buildEnvironment()).toBe(expected);
  });
});
