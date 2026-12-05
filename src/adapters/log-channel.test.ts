import { describe, expect, it } from "vitest";
import { asId } from "../domain/ids.js";
import type { OutboundMessage } from "../ports/channel.js";
import type { AssignmentNotice } from "../ports/notice.js";
import type { NotificationMessage } from "../ports/notification.js";
import { LogChannel, type WrittenText } from "./log-channel.js";

/**
 * The replacement for the three outbox adapters (#934).
 *
 * What these pin is that all three ports still work through ONE class, and that the
 * logged line is usable rather than merely descriptive. Since issue #1030 the crew link in it
 * carries no secret, so it is the same line in dev and in a production log.
 */

const T0 = new Date("2026-07-01T12:00:00.000Z");
const CREW = asId<"CrewMemberId">("crew-a");

const chan = (lines: string[]) =>
  new LogChannel({
    linkBase: "https://x.test/",
    now: () => T0,
    sink: (l) => lines.push(l),
    revealBookingCodes: true,
  });

const ask = (): OutboundMessage => ({
  to: { crewMemberId: CREW, phone: "+15555550100" },
  kind: "ask",
  body: "Muster: Sat, Jul 4 · Hops · captain — yes or no?",
  seatId: asId<"SeatId">("seat-1"),
  askId: asId<"AskId">("ask-1"),
});

const notice = (): AssignmentNotice => ({
  to: { crewMemberId: CREW, phone: "+15555550100" },
  action: "added",
  shiftId: asId<"ShiftId">("shift-1"),
  body: "You're on the Sat, Jul 4 Hops shift.",
});

const ring = (): NotificationMessage => ({
  to: { crewMemberId: CREW, phone: "+15555550100" },
  threadId: asId<"ThreadId">("thread-1"),
  mode: "content",
  body: "New message from the office.",
  messageIds: [asId<"MessageId">("msg-1")],
});

/** A customer-facing receipt whose body carries a live booking credential. */
const receipt = (code: string): OutboundMessage => ({
  to: { email: "mary@x.io", phone: "+15555550199" },
  kind: "receipt",
  body: `Your trip is confirmed. Manage it here: https://x.test/b/${code}`,
});

const CODE = "0123456789ABCD"; // 14 chars from BOOKING_CODE_ALPHABET

describe("LogChannel — a booking code is a credential (#955)", () => {
  /**
   * `revealBookingCodes: false` is the production posture. (It was `mintLink`, and it only ever
   * governed the CREW magic link this class minted, until issue #1030 retired it.) A customer receipt arrives with its link already composed into `body`, so
   * the guard never saw it — and #955 made that matter. Before that change a receipt reached this
   * sink only when BOTH email and SMS were unconfigured, which the now-deleted `app/lib/unsent.ts`
   * called rare and accepted. Every send site falls back here now, so on a Twilio-dark deploy with
   * email working it is every confirmation and every recovery link, written where log-read access
   * alone can collect them.
   *
   * A booking code is a bearer credential by `booking-code.ts`'s own words, it resolves with no
   * session, and it never expires.
   */
  it("redacts a /b/<code> in the body by default (production)", async () => {
    const lines: string[] = [];
    const c = new LogChannel({
      linkBase: "https://x.test/",
      now: () => T0,
      sink: (l) => lines.push(l),
      // revealBookingCodes absent = the production posture
    });

    await c.send(receipt(CODE));

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(CODE);
    // Still legible as a record: you can tell WHAT did not go out and to WHOM.
    expect(lines[0]).toContain("Your trip is confirmed.");
    expect(lines[0]).toContain("+15555550199");
    expect(lines[0]).toContain("/b/<redacted>");
  });

  it("leaves the code intact in dev, where the clickable link is the entire point", async () => {
    const lines: string[] = [];
    await chan(lines).send(receipt(CODE));
    expect(lines[0]).toContain(`https://x.test/b/${CODE}`);
  });
});

describe("LogChannel", () => {
  it("carries the body VERBATIM — a summarised ask is not an ask", async () => {
    const lines: string[] = [];
    await chan(lines).send(ask());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Muster: Sat, Jul 4 · Hops · captain — yes or no?");
  });

  it("says NOT SENT, and names who it was for", async () => {
    const lines: string[] = [];
    await chan(lines).send(ask());
    // This runs precisely when nothing left the building. A line that reads like a send
    // is worse than no line.
    expect(lines[0]).toContain("NOT SENT");
    expect(lines[0]).toContain("crew-a");
    expect(lines[0]).toContain("+15555550100");
  });

  it("an ask carries a plain link to /crew — where Yes/No is answered — and no secret", async () => {
    const lines: string[] = [];
    await chan(lines).send(ask());
    expect(lines[0]).toContain("https://x.test/crew");
    expect(lines[0]).not.toMatch(/crew\/auth|[?&]t=/);
  });

  it("serves all THREE ports from one send, discriminated by payload shape", async () => {
    // Same discrimination as `TwilioChannel` — `threadId` ⇒ ring, `action` ⇒ notice,
    // else ask. Getting this wrong swaps two messages that read nothing alike.
    const lines: string[] = [];
    const c = chan(lines);
    await c.send(ask());
    await c.send(notice());
    await c.send(ring());

    expect(lines[0]).toContain("[channel:ask]");
    expect(lines[1]).toContain("[channel:notice:added]");
    expect(lines[2]).toContain("[channel:ring]");
  });

  it("deep-links a ring into its thread, and does NOT do so for the other two", async () => {
    const lines: string[] = [];
    const c = chan(lines);
    await c.send(ring());
    await c.send(ask());
    // A ring that lands on the shift list instead of the message is a different message.
    expect(lines[0]).toContain("https://x.test/crew/threads/thread-1");
    expect(lines[1]).not.toContain("/crew/threads/");
  });

  it("reports a ref that cannot be mistaken for a transmission", async () => {
    const res = await chan([]).send(ask());
    expect(res.ref).toBe("logged-ask");
    expect(res.deliveredAt).toBe(T0.toISOString());
  });

  it("degrades for a GUEST recipient rather than throwing, exactly as TwilioChannel does", async () => {
    // `@code-review` on #934: the first draft called `requireCrewId` before the dispatch,
    // so every message needed a crew id. `TwilioChannel` only requires one in its crew
    // branches — a receipt to a booking customer has no crew id at all (DEC-122). Two
    // adapters at the same port type must not disagree about who they accept.
    const lines: string[] = [];
    await chan(lines).send({
      to: { email: "guest@x.test", phone: "+15555559999" },
      kind: "receipt",
      body: "Your booking is confirmed.",
      link: "https://x.test/b/ABC123",
    });
    expect(lines[0]).toContain("[channel:receipt]");
    expect(lines[0]).toContain("guest@x.test");
    // The composed link is passed through, NOT replaced by a crew link.
    expect(lines[0]).toContain("https://x.test/b/ABC123");
    expect(lines[0]).not.toContain("https://x.test/crew");
  });

  it("honours a pre-composed link on an ask instead of writing over it", async () => {
    const lines: string[] = [];
    await chan(lines).send({ ...ask(), link: "https://x.test/already-composed" });
    expect(lines[0]).toContain("https://x.test/already-composed");
    expect(lines[0]).not.toContain("https://x.test/crew");
  });

  it("carries the same plain crew link in production — there is no secret left to withhold", async () => {
    // Until issue #1030 this class minted a live 24h credential into the line, so production
    // (`/security-review` on #934) had to mint nothing. The link now signs no one in: a
    // signed-out crew member lands on the code door. So the production line keeps it.
    const lines: string[] = [];
    const c = new LogChannel({
      linkBase: "https://x.test",
      now: () => T0,
      sink: (l) => lines.push(l),
      // revealBookingCodes absent = the production posture
    });
    await c.send(ask());
    expect(lines[0]).toContain("Muster: Sat, Jul 4 · Hops · captain — yes or no?");
    expect(lines[0]).toContain("https://x.test/crew");
    expect(lines[0]).not.toMatch(/crew\/auth|[?&]t=/);
  });

  it("says so when the crew member has no phone on file", async () => {
    // Different failure from an unconfigured channel, and the line has to tell them apart.
    const lines: string[] = [];
    await chan(lines).send({ ...ask(), to: { crewMemberId: CREW } });
    expect(lines[0]).toContain("no phone on file");
  });
});

/**
 * The texts page's copy of each written text (issue #1315). `record` is handed the same body and
 * link the sink's line carries, after redaction, and the time the channel wrote it. This is the one
 * layer that owns the text's shape; `app/lib/sms.test.ts` only checks that a send lands in the list.
 */
describe("LogChannel — record (issue #1315)", () => {
  const recording = (opts: { revealBookingCodes?: boolean } = {}) => {
    const lines: string[] = [];
    const recorded: WrittenText[] = [];
    const c = new LogChannel({
      linkBase: "https://x.test/",
      now: () => T0,
      sink: (l) => lines.push(l),
      record: (t) => recorded.push(t),
      ...opts,
    });
    return { c, lines, recorded };
  };

  it("AC1: an ask is recorded once, with its kind, its to, its at, and the body and link its line carries", async () => {
    const { c, lines, recorded } = recording({ revealBookingCodes: true });
    await c.send(ask());

    const text = `${ask().body}\nhttps://x.test/crew`;
    expect(recorded).toEqual([{ kind: "ask", to: ask().to, text, at: T0.toISOString() }]);
    expect(lines[0]!.endsWith(`\n${text}`)).toBe(true);
  });

  it("AC1: a notice and a ring are recorded with the channel's own kinds and links", async () => {
    const { c, recorded } = recording({ revealBookingCodes: true });
    await c.send(notice());
    await c.send(ring());

    expect(recorded).toEqual([
      { kind: "notice:added", to: notice().to, text: `${notice().body}\nhttps://x.test/crew`, at: T0.toISOString() },
      {
        kind: "ring",
        to: ring().to,
        text: `${ring().body}\nhttps://x.test/crew/threads/thread-1`,
        at: T0.toISOString(),
      },
    ]);
  });

  it("AC1: a guest's text with a composed link is recorded as body then link", async () => {
    const { c, recorded } = recording({ revealBookingCodes: true });
    const msg: OutboundMessage = {
      to: { phone: "+15555550199" },
      kind: "booking_request",
      body: "A booking needs you.",
      link: "https://x.test/admin/calendar",
    };
    await c.send(msg);

    expect(recorded).toEqual([
      {
        kind: "booking_request",
        to: msg.to,
        text: "A booking needs you.\nhttps://x.test/admin/calendar",
        at: T0.toISOString(),
      },
    ]);
  });

  it("AC1: the recorded text is the redacted one when booking codes are not revealed", async () => {
    const { c, lines, recorded } = recording();
    await c.send(receipt(CODE));

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.text).not.toContain(CODE);
    expect(recorded[0]!.text).toBe("Your trip is confirmed. Manage it here: https://x.test/b/<redacted>");
    expect(lines[0]!.endsWith(`\n${recorded[0]!.text}`)).toBe(true);
  });
});
