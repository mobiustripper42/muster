import { describe, expect, it } from "vitest";
import { vesselClockOf } from "@core/config/tenant.js";
import { fmt12 } from "../../../lib/format";
import { checkNotice } from "./check-notice";

/**
 * Which notice the texts page shows after a press (issue #1315, AC9). The address carries a code and
 * a time, never a sentence (DEC-147); this is the one place that turns them into a line. The lines'
 * words are the builder's (Wording 4 to 6) and are not asserted here: what is checked is which
 * state gets a line, that the two refusals are told apart, and the time of day inside the first.
 */
describe("checkNotice", () => {
  const AT = "2026-12-04T19:14:00.000Z";

  it("AC9: ran with a valid at gives a line carrying that time of day, in the tenant's timezone", () => {
    const line = checkNotice("ran", AT);
    expect(line).not.toBeNull();
    expect(line).toContain(fmt12(vesselClockOf(new Date(AT))));
  });

  it("AC9: ran's line follows its at", () => {
    const later = "2026-12-04T21:47:00.000Z";
    const line = checkNotice("ran", later);
    expect(line).not.toBeNull();
    expect(line).toContain(fmt12(vesselClockOf(new Date(later))));
    expect(line).not.toBe(checkNotice("ran", AT));
  });

  it("AC9: no_secret gives a line", () => {
    const line = checkNotice("no_secret", undefined);
    expect(typeof line).toBe("string");
    expect(line).not.toBe("");
  });

  it("AC9: failed gives a line, and not no_secret's", () => {
    const line = checkNotice("failed", undefined);
    expect(typeof line).toBe("string");
    expect(line).not.toBe("");
    expect(line).not.toBe(checkNotice("no_secret", undefined));
  });

  it("AC9: any other check gives no notice", () => {
    // Passes against the stub; its partners are the three line-giving tests above.
    for (const check of [undefined, "", "nope", "RAN", "toString", "constructor", "__proto__"]) {
      expect(checkNotice(check, AT), String(check)).toBeNull();
    }
  });

  it("AC9: ran with an at that is not a time gives no notice", () => {
    // Passes against the stub; its partner is the first test above.
    for (const at of [undefined, "", "yesterday", "2026-12-04", "2026-02-30T12:00:00.000Z"]) {
      expect(checkNotice("ran", at), String(at)).toBeNull();
    }
  });
});
