/**
 * The tab-name and breadcrumb gate (issue #502).
 *
 * **Every page names itself in the browser tab**, from one list, `PAGE_NAMES`, so the back
 * button's history reads Purchases, Calendar, Customers rather than a column of "Muster". The list
 * and the page folders are compared in both directions, so a page added tomorrow with no name
 * fails here the day it is added, and so does a name left behind by a page that was deleted.
 *
 * **Every admin page is one of three kinds:**
 *  1. a top page, in `FLAT_LINKS`, with no breadcrumb;
 *  2. a page in a menu group, in `GROUPS`, whose breadcrumb is its group and then its name;
 *  3. a page opened from another page, in `OPENED_FROM`, whose breadcrumb is that page's own
 *     breadcrumb with that page as a link back, then its name.
 * A page that is none of the three fails here. That rule is how seventeen of twenty-nine admin
 * pages ended up with no breadcrumb at all: nothing said they had to have one.
 *
 * This reads the page files as text, on purpose. A page cannot be loaded in this suite (no page
 * is drawn, and the root layout calls `next/font/local`), so the gate checks what each file says:
 * `pageMetadata("<its route>")` and `<Breadcrumb route="<its route>">` with the route typed as a
 * string literal. A route held in a constant or built from parts fails, because the gate cannot
 * read it.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FLAT_LINKS, GROUPS } from "./admin-links.js";
import {
  ENV_MARKER,
  OPENED_FROM,
  PAGE_NAMES,
  adminCrumb,
  pageArea,
  titleTemplate,
} from "./page-names.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Every `page.tsx` under `app/`, as a repo-relative path with forward slashes. */
function pageFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...pageFiles(path));
    else if (entry.name === "page.tsx") out.push(relative(ROOT, path).split(sep).join("/"));
  }
  return out;
}

/** `app/(admin)/admin/calendar/[reservationId]/page.tsx` → `/admin/calendar/[reservationId]`. */
function routeOf(file: string): string {
  const segments = file
    .split("/")
    .slice(1, -1)
    .filter((s) => !/^\(.+\)$/.test(s));
  return `/${segments.join("/")}`;
}

interface Page {
  file: string;
  route: string;
  text: string;
}

const PAGES: Page[] = pageFiles(join(ROOT, "app")).map((file) => ({
  file,
  route: routeOf(file),
  text: readFileSync(join(ROOT, file), "utf8"),
}));

/** The admin page files: those under `app/(admin)/admin/`. */
const ADMIN_PAGES = PAGES.filter((p) => p.file.startsWith("app/(admin)/admin/"));

/** A page "has a name" unless the list says `null` — a page missing from the list counts as named,
 *  so it still owes its `pageMetadata` call and its breadcrumb. */
const named = (p: Page) => PAGE_NAMES[p.route] !== null;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `pageMetadata("<route>")`, in either quote style. */
const callsPageMetadata = (text: string, route: string) =>
  new RegExp(`pageMetadata\\(\\s*(["'])${escapeRegExp(route)}\\1\\s*\\)`).test(text);

/** `<Breadcrumb … route="<route>" …>`, in either quote style, with or without braces. */
const drawsBreadcrumb = (text: string, route: string) =>
  new RegExp(
    `<Breadcrumb\\b(?:(?!<|/>)[\\s\\S])*?\\broute=\\{?\\s*(["'])${escapeRegExp(route)}\\1`,
  ).test(text);

const FLAT_HREFS = new Set(FLAT_LINKS.map((l) => l.href));
const GROUP_HREFS = new Set(GROUPS.flatMap((g) => g.links.map((l) => l.href)));
const MENU_HREFS = new Set([...FLAT_HREFS, ...GROUP_HREFS]);

/** The six opened pages and the page each is opened from, as Interfaces lists them. */
const SPEC_OPENED_FROM: Record<string, string> = {
  "/admin/calendar/[reservationId]": "/admin/calendar",
  "/admin/customers/[customerId]": "/admin/customers",
  "/admin/shift/[shiftId]": "/admin/shifts",
  "/admin/departure/[eventId]": "/admin/calendar",
  "/admin/messages/[threadId]": "/admin/messages",
  "/admin/import/run/[id]": "/admin/import",
};

describe("tab names (AC1)", () => {
  it("AC1: every page's route is a key of PAGE_NAMES", () => {
    // A walk that found nothing would pass every gate here, so say it found the root page.
    expect(PAGES.map((p) => p.route)).toContain("/");
    const missing = PAGES.filter((p) => !Object.hasOwn(PAGE_NAMES, p.route)).map((p) => p.route);
    expect(missing).toEqual([]);
  });

  it("AC1: every key of PAGE_NAMES is a real page's route", () => {
    const routes = new Set(PAGES.map((p) => p.route));
    const stray = Object.keys(PAGE_NAMES).filter((r) => !routes.has(r));
    expect(stray).toEqual([]);
  });

  it("AC1: every page with a name calls pageMetadata with its own route", () => {
    const missing = PAGES.filter((p) => named(p) && !callsPageMetadata(p.text, p.route)).map(
      (p) => p.file,
    );
    expect(missing).toEqual([]);
  });
});

describe("one tab name per page in each part of the app (AC2)", () => {
  it("AC2: pageArea puts /admin and below in admin, /crew and below in crew, the rest in customer", () => {
    const cases: [string, "admin" | "crew" | "customer"][] = [
      ["/admin", "admin"],
      ["/admin/purchases", "admin"],
      ["/admin/calendar/[reservationId]", "admin"],
      ["/crew", "crew"],
      ["/crew/threads/[threadId]", "crew"],
      ["/crew/shift/[shiftId]/check-in/[eventId]", "crew"],
      ["/", "customer"],
      ["/book", "customer"],
      ["/book/checkout", "customer"],
      ["/b/[code]", "customer"],
      ["/p/[token]", "customer"],
      ["/w/[code]", "customer"],
    ];
    expect(cases.map(([route]) => [route, pageArea(route)])).toEqual(cases);
  });

  it("AC2: no two pages in one part of the app share a tab name", () => {
    const seen = new Map<string, string>();
    const repeated: string[] = [];
    for (const [route, name] of Object.entries(PAGE_NAMES)) {
      if (name === null) continue;
      const key = `${pageArea(route)}\u0000${name}`;
      const first = seen.get(key);
      if (first === undefined) seen.set(key, route);
      else repeated.push(`${first} and ${route} are both "${name}"`);
    }
    expect(repeated).toEqual([]);
  });
});

describe("every admin page is one of three kinds (AC3)", () => {
  it("AC3: every named admin page is in the flat menu, in a menu group, or opened from a menu page", () => {
    expect(ADMIN_PAGES.length).toBeGreaterThan(0);
    const strays = ADMIN_PAGES.filter(named)
      .filter((p) => {
        if (MENU_HREFS.has(p.route)) return false;
        const parent = Object.hasOwn(OPENED_FROM, p.route) ? OPENED_FROM[p.route] : undefined;
        return parent === undefined || !MENU_HREFS.has(parent);
      })
      .map((p) => p.route);
    expect(strays).toEqual([]);
  });

  it("AC3: every named admin page outside the flat menu draws a Breadcrumb for its own route", () => {
    const missing = ADMIN_PAGES.filter(
      (p) => named(p) && !FLAT_HREFS.has(p.route) && !drawsBreadcrumb(p.text, p.route),
    ).map((p) => p.file);
    expect(missing).toEqual([]);
  });
});

describe("the dev tab (AC4)", () => {
  it.each(["development", "preview"] as const)(
    "AC4: the %s template differs from production's and puts its marker before the page's name",
    (env) => {
      const template = titleTemplate(env);
      const marker = ENV_MARKER[env];
      expect(template).not.toBe(titleTemplate("production"));
      expect(marker).not.toBe("");
      expect(template).toContain("%s");
      expect(template).toContain(marker);
      expect(template.indexOf(marker)).toBeLessThan(template.indexOf("%s"));
    },
  );

  it("AC4: the production template has a place for the page's name", () => {
    expect(titleTemplate("production")).toContain("%s");
  });

  it("AC4: the root layout's title is TITLE by default, templated for this build", () => {
    // Whitespace dropped, so a line break or a formatter's spacing cannot fail it.
    const layout = readFileSync(join(ROOT, "app/layout.tsx"), "utf8").replace(/\s+/g, "");
    expect(layout).toMatch(/title:\{default:TITLE,template:titleTemplate\(buildEnvironment\(\)\),?\}/);
  });
});

describe("a menu page's breadcrumb (AC5)", () => {
  it("AC5: a page in a menu group shows its group, then its menu label, neither a link", () => {
    const pairs = GROUPS.flatMap((g) => g.links.map((l) => ({ group: g, link: l })));
    expect(pairs.map(({ link }) => ({ href: link.href, crumb: adminCrumb(link.href) }))).toEqual(
      pairs.map(({ group, link }) => ({
        href: link.href,
        crumb: [{ label: group.label }, { label: link.label }],
      })),
    );
  });

  it("AC5: a top page in the flat menu has no breadcrumb", () => {
    expect(FLAT_LINKS.map((l) => ({ href: l.href, crumb: adminCrumb(l.href) }))).toEqual(
      FLAT_LINKS.map((l) => ({ href: l.href, crumb: [] })),
    );
  });
});

describe("an opened page's breadcrumb (AC6)", () => {
  it("AC6: OPENED_FROM holds exactly the six opened pages, each with the page it is opened from", () => {
    expect(OPENED_FROM).toEqual(SPEC_OPENED_FROM);
  });

  /**
   * The parent's parts: its group's label (no link) when it sits in a group, then its menu label
   * linking to it. A flat parent gives that one linked part, though its own page has no
   * breadcrumb.
   */
  function parentParts(parent: string): { label: string; href?: string }[] {
    const flat = FLAT_LINKS.find((l) => l.href === parent);
    if (flat) return [{ label: flat.label, href: parent }];
    for (const g of GROUPS) {
      const link = g.links.find((l) => l.href === parent);
      if (link) return [{ label: g.label }, { label: link.label, href: parent }];
    }
    throw new Error(`${parent} is in neither FLAT_LINKS nor GROUPS`);
  }

  it("AC6: an opened page shows its parent's parts, the parent linking back, then its own name", () => {
    const routes = Object.keys(SPEC_OPENED_FROM);
    expect(routes.map((route) => ({ route, crumb: adminCrumb(route) }))).toEqual(
      routes.map((route) => ({
        route,
        crumb: [...parentParts(SPEC_OPENED_FROM[route]!), { label: PAGE_NAMES[route] }],
      })),
    );
    // A `null` or missing name would make the last part's label nothing at all.
    for (const route of routes) expect(typeof PAGE_NAMES[route], route).toBe("string");
  });
});
