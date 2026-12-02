import { buildAllTimeOff, type TimeOffByCrew } from "@core/crew/time-off.js";
import type { CrewMember } from "@core/domain/entities.js";
import { Notice } from "../../../../components/ui/notice";
import { Badge } from "../../../../components/ui/badge";
import { Shell } from "../../../../components/ui/shell";
import { AdminSignedOut } from "../../../../components/admin/admin-signed-out";
import { SubmitButton } from "../../../../components/ui/submit-button";
import { UnsavedGuard } from "../../../../components/ui/unsaved-guard";
import { VersionTag } from "../../../../components/ui/version-tag";
import { readSubject } from "../../../lib/auth";
import { errCopyFor } from "../../../lib/err-copy";
import { readFormDraft, type FormDraft } from "../../../lib/form-draft";
import { fmtDateRange } from "../../../lib/format";
import { getRepo } from "../../../lib/repo";
import { ADMIN_LOG_HINT, logSwallowed } from "../../../lib/swallowed";
import { adminAddTimeOff, adminRemoveTimeOff, type AdminTimeOffErr } from "./actions";
import { Field } from "../../../../components/ui/field";
import { Input, Select } from "../../../../components/ui/input";
import { Card } from "../../../../components/ui/card";
import { Breadcrumb } from "../../../../components/admin/breadcrumb";
import { pageMetadata } from "../../../lib/page-names";

export const metadata = pageMetadata("/admin/time-off");

/**
 * /admin/time-off (#332, SPEC §2.1, DEC-009) — the office's view of everyone's
 * time off, plus the lever to set it. Scan who's out before working a shift; put
 * a crew member out (e.g. active-duty leave — a far-future end date = "indefinite").
 * Operator authority: add for anyone, remove anyone's (no ownership gate). Read
 * over `buildAllTimeOff`; still subtractive (DEC-009 — off-dates, not availability).
 */

export const dynamic = "force-dynamic";

type Search = { added?: string; removed?: string; err?: string };

const ERR_COPY: Record<AdminTimeOffErr, string> = {
  bad_date: "That date didn’t look right — check the day and try again.",
  end_before_start: "The end date is before the start — flip them and try again.",
  no_crew: "Pick a crew member first.",
  error: "Couldn’t save that just now — try again in a moment.",
};

export default async function AdminTimeOff({
  searchParams,
}: {
  searchParams: Promise<Search>;
}) {
  const sp = await searchParams;
  const subject = await readSubject();
  if (!subject || subject.kind !== "admin")
    return <AdminSignedOut subject={subject} />;

  let groups: TimeOffByCrew[];
  let crew: CrewMember[];
  try {
    const repo = getRepo();
    [groups, crew] = await Promise.all([
      buildAllTimeOff(repo),
      repo.listCrewMembers(),
    ]);
  } catch (e) {
    logSwallowed("admin/time-off", e, "the time-off groups and roster did not load");
    return (
      <Shell width="3xl">
        <Notice>Couldn’t reach the roster right now. {ADMIN_LOG_HINT}</Notice>
      </Shell>
    );
  }

  // Pickable = everyone still on lists (archived crew are off everything already).
  const pickable = crew
    .filter((c) => c.status !== "archived")
    .sort((a, b) => a.name.localeCompare(b.name));
  const errCopy = errCopyFor(ERR_COPY, sp.err, "error");
  // The refused add's own values (#780) — including the crew select, which React reverts to its
  // mount value on every form reset no matter what state wraps it.
  const draft = sp.err ? await readFormDraft("/admin/time-off") : null;

  return (
    <Shell width="3xl">
      <header className="flex flex-col gap-1">
        <Breadcrumb route="/admin/time-off" />
        <h1 className="text-xl font-semibold text-ink">Time off</h1>
      </header>
      <p className="text-sm text-muted">
        Who’s out, and when. Crew don’t get asked for shifts on these dates. For
        someone out indefinitely (e.g. active-duty leave), set a far-off end date.
      </p>

      {sp.added && <Notice tone="ok">Added.</Notice>}
      {sp.removed && <Notice tone="ok">Removed.</Notice>}
      {errCopy && <Notice tone="bad">{errCopy}</Notice>}

      <AddForm crew={pickable} draft={draft} />

      <section className="flex flex-col gap-3">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">
          Everyone’s time off
        </h2>
        {groups.length === 0 ? (
          <Notice>No time off on the books — everyone’s available.</Notice>
        ) : (
          groups.map((g) => (
            <Card
              key={g.crewMemberId}
              className={`flex flex-col gap-2 ${g.archived ? "opacity-60" : ""}`}
            >
              <span className="flex items-center gap-2">
                <span className="font-semibold text-ink">{g.crewName}</span>
                {g.archived && (
                  <Badge>Archived</Badge>
                )}
              </span>
              <ul className="flex flex-col gap-1">
                {g.windows.map((w) => (
                  <li key={w.id} className="flex items-center justify-between gap-3">
                    <span className="text-sm text-ink">{fmtDateRange(w.start, w.end)}</span>
                    <form action={adminRemoveTimeOff}>
                      <input type="hidden" name="id" value={w.id} />
                      <SubmitButton className="btn-quiet text-bad">
                        Remove
                      </SubmitButton>
                    </form>
                  </li>
                ))}
              </ul>
            </Card>
          ))
        )}
      </section>

      <VersionTag />
    </Shell>
  );
}

/** Put a crew member out — pick who, then the span. Native date inputs, no JS
 *  (DEC-026). The domain enforces `start ≤ end`. */
function AddForm({ crew, draft }: { crew: CrewMember[]; draft: FormDraft | null }) {
  return (
    <Card
      action={adminAddTimeOff}
      as="form" className="flex flex-col gap-3"
    >
      <UnsavedGuard restored={draft !== null} />
      <h2 className="text-sm font-semibold text-ink">Add time off</h2>
      <Field label="Crew member" htmlFor="crewMemberId">
        <Select
          id="crewMemberId"
          name="crewMemberId"
          required
          defaultValue={draft?.get("crewMemberId") ?? ""}
        >
          <option value="" disabled>
            Select crew…
          </option>
          {crew.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
      </Field>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Field label="First day off" htmlFor="start" className="flex-1">
          <Input
            id="start"
            name="start"
            type="date"
            defaultValue={draft?.get("start") ?? ""}
            required
          />
        </Field>
        <Field label="Last day off" htmlFor="end" className="flex-1">
          <Input
            id="end"
            name="end"
            type="date"
            defaultValue={draft?.get("end") ?? ""}
            required
          />
        </Field>
      </div>
      <SubmitButton className="btn-primary min-h-[48px]">
        Add time off
      </SubmitButton>
    </Card>
  );
}
