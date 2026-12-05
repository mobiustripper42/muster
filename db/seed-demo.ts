/**
 * `db:seed:demo` — build the demo week (issue #1316): the six crewed boats, an invented crew, and
 * invented bookings with the shape of a peak July week, placed so the busy Saturday is always the
 * one coming up. `docs/DEMO.md` is the script that walks it.
 *
 * **Run it through the reset, never by hand:**
 *
 *   npm run db:reset:dev -- --seeds demo
 *
 * The reset's own guard refuses a database that isn't local, and the reset does the emptying. This
 * seed runs once on an emptied database and is not made safe to run twice. `npm run db:reset:dev`
 * with no flag puts the usual dev world back.
 *
 * Every booking goes through the real booking and payment steps on the fake payment provider, so no
 * Stripe key is needed and no text leaves the machine. `SEED_TODAY` pins the day, as the other
 * seeds read it.
 */
import { existsSync } from "node:fs";
import { FakePaymentPort } from "../src/adapters/fake-payment.js";
import { PostgresRepository } from "../src/adapters/postgres-repository.js";
import { vesselDateOf } from "../src/config/tenant.js";
import { demoPlan, loadDemoWeek } from "../src/reservations/seed-demo.js";
import { DEFAULT_DATABASE_URL } from "./migrate.js";

if (existsSync(".env.local")) {
  const inlineDb = process.env.DATABASE_URL;
  process.loadEnvFile(".env.local");
  if (inlineDb) process.env.DATABASE_URL = inlineDb;
}

const args = process.argv.slice(2);
const url = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;

// Local-DB guard (mirrors db:seed:reservation): this writes synthetic rows — never a shared/prod DB.
const isLocal = /(?:@|\/\/)(?:localhost|127\.0\.0\.1)[:/]/.test(url);
if (!isLocal && !args.includes("--force")) {
  console.error(
    `Refusing: DATABASE_URL doesn't look local (${url.replace(/:[^:@/]*@/, ":***@")}).\n` +
      `This seed writes synthetic rows — run it against a local/preview DB, or pass --force.`,
  );
  process.exit(1);
}

const repo = PostgresRepository.fromConnectionString(url);
try {
  const plan = demoPlan(process.env.SEED_TODAY ?? vesselDateOf(new Date()));
  const week = await loadDemoWeek(repo, plan, {
    payments: new FakePaymentPort(),
    now: () => new Date().toISOString(),
  });

  console.log(`✓ Built the demo week (db: ${new URL(url).host}).`);
  console.log(`  today         ${plan.todayISO}`);
  console.log(`  busy Saturday ${plan.busySaturday}`);
  console.log(`  bookings      ${plan.bookings.length}`);
  console.log(`  admin         ${week.adminEmail}   (sign in at /crew with a code, then switch to admin)`);
  console.log(`  open shift    ${week.openShiftId}`);
  console.log(`  Brew boat's booking page   ${process.env.APP_BASE_URL || "http://localhost:3000"}${week.brewBookHref}`);
  console.log("");
  console.log("The script is docs/DEMO.md.");
} finally {
  await repo.close();
}
