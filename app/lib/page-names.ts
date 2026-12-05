/**
 * Every page's tab name, and the admin breadcrumb's parts (issue #502).
 *
 * **One list, not a title typed into each page.** `PAGE_NAMES` is keyed by route, so
 * `app/lib/page-names.test.ts` can compare it with the page folders in both directions and check
 * that no two pages in one part of the app share a name. A page gives only its own name
 * (`pageMetadata("<its route>")`); the app's name and the dev marker are added once, by the root
 * layout's title template (`titleTemplate`).
 *
 * **Every admin page is one of three kinds**, and the breadcrumb reads off which: a top page in
 * `FLAT_LINKS` (no breadcrumb), a page in a `GROUPS` group (its group, then its name), or a page
 * opened from another page, named in `OPENED_FROM` (that page's own parts with it as a link back,
 * then its name). The gate test fails a page that is none of the three.
 *
 * The menu's own list is read here, never `visibleAdminNav`: a page whose menu entry is switched
 * off still has a name and a breadcrumb.
 *
 * This file imports nothing that draws, so the gate can load it. The drawing is
 * `components/admin/breadcrumb.tsx`.
 */
import type { BuildEnvironment } from "@core/config/deploy.js";
import { FLAT_LINKS, GROUPS } from "./admin-links";
import { CREW_LINKS } from "./crew-links";

/** The app's name, as the tab shows it after the page's own. */
export const APP_NAME = "Muster";

/** The tab's marker for a dev and a preview build, ahead of the page's name. */
export const ENV_MARKER: Readonly<Record<"development" | "preview", string>> = {
  development: "Dev",
  preview: "Pre",
};

/** A page opened from another page → the route of the page it is opened from. */
export const OPENED_FROM: Readonly<Record<string, string>> = {
  "/admin/calendar/[reservationId]": "/admin/calendar",
  "/admin/customers/[customerId]": "/admin/customers",
  "/admin/shift/[shiftId]": "/admin/shifts",
  "/admin/departure/[eventId]": "/admin/calendar",
  "/admin/messages/[threadId]": "/admin/messages",
  "/admin/import/run/[id]": "/admin/import",
};

/** Each admin menu page's name is its link's label, read from the menu and not typed again. */
const MENU_NAMES: Record<string, string> = Object.fromEntries(
  [...FLAT_LINKS, ...GROUPS.flatMap((g) => g.links)].map((l) => [l.href, l.label]),
);

/** Each crew menu page's name is its link's label in the crew menu. */
const CREW_MENU_NAMES: Record<string, string> = Object.fromEntries(
  CREW_LINKS.map((l) => [l.href, l.label]),
);

/**
 * Every page's tab name, keyed by its route: the page's file path without `app/`, without any
 * `(group)/` segment and without `/page.tsx`, with a leading `/` (`app/page.tsx` is `/`). `null`
 * is a page that only sends you elsewhere, which keeps the layout's own title.
 */
export const PAGE_NAMES: Readonly<Record<string, string | null>> = {
  // Pages that only send you elsewhere.
  "/": null,
  "/admin": null,
  "/admin/[...slug]": null,
  "/crew/[...slug]": null,

  // Admin: the menu's own name, except the two pages the menu both calls Audit.
  ...MENU_NAMES,
  "/admin/asks": "Crew audit",
  "/admin/booking-audit": "Booking audit",
  // Admin pages opened from another page.
  "/admin/calendar/[reservationId]": "Booking",
  "/admin/customers/[customerId]": "Customer",
  "/admin/shift/[shiftId]": "Shift",
  "/admin/departure/[eventId]": "Departure",
  "/admin/messages/[threadId]": "Conversation",
  "/admin/import/run/[id]": "Import run",

  // Crew: the title each page already shows. The six in the crew menu read its labels.
  ...CREW_MENU_NAMES,
  "/crew/threads/[threadId]": "Conversation",
  "/crew/open": "Pick up a shift",
  "/crew/shift/[shiftId]": "Shift",
  "/crew/shift/[shiftId]/check-in/[eventId]": "Check in",

  // Customer.
  "/book": "Book a trip",
  "/book/checkout": "Checkout",
  "/book/success": "Booking status",
  "/book/cancel": "Booking cancelled",
  "/p/[token]": "Pay for your trip",
  "/b/[code]": "Your booking",
  "/b/[code]/party": "Your party",
  "/b/find": "Find your booking",
  "/w/[code]": "Your trip",

  // Dev only (issue #1315): the texts Muster would have sent, for a demo.
  "/dev/texts": "Texts",
};

/** Which part of the app a route belongs to. */
export function pageArea(route: string): "admin" | "crew" | "customer" {
  if (route === "/admin" || route.startsWith("/admin/")) return "admin";
  if (route === "/crew" || route.startsWith("/crew/")) return "crew";
  return "customer";
}

/**
 * The metadata a page exports so the tab carries its name. The route is typed in the page file as
 * a string literal: the gate reads the file's text. A page with no name has nothing to give, and
 * asking for one is a mistake worth failing the build on.
 */
export function pageMetadata(route: string): { title: string } {
  const name = Object.hasOwn(PAGE_NAMES, route) ? PAGE_NAMES[route] : undefined;
  if (typeof name !== "string") throw new Error(`pageMetadata: ${route} has no tab name`);
  return { title: name };
}

/** The root layout's title template for this build, with `%s` where the page's name goes. */
export function titleTemplate(env: BuildEnvironment): string {
  if (env === "production") return `%s · ${APP_NAME}`;
  return `${ENV_MARKER[env]} · %s · ${APP_NAME}`;
}

/** One part of a breadcrumb: a plain label, or a link back when it has an `href`. */
export interface Crumb {
  label: string;
  href?: string;
}

/** A menu page's own parts: its group's label, then its menu label. Neither is a link. */
function menuParts(route: string): Crumb[] | null {
  for (const g of GROUPS) {
    const link = g.links.find((l) => l.href === route);
    if (link) return [{ label: g.label }, { label: link.label }];
  }
  return null;
}

/** A parent's parts when a page is opened from it: its group's label, then its label as a link. */
function parentParts(route: string): Crumb[] {
  const flat = FLAT_LINKS.find((l) => l.href === route);
  if (flat) return [{ label: flat.label, href: route }];
  const parts = menuParts(route) ?? [];
  const own = parts.pop();
  return own ? [...parts, { label: own.label, href: route }] : [];
}

/**
 * An admin page's breadcrumb parts. A top page in the flat menu has none. A page in a group is
 * its group, then its menu label. An opened page is its parent's parts, the parent linking back,
 * then its own name. A route that is none of the three has none, which the gate test refuses.
 */
export function adminCrumb(route: string): Crumb[] {
  const inGroup = menuParts(route);
  if (inGroup) return inGroup;
  const parent = Object.hasOwn(OPENED_FROM, route) ? OPENED_FROM[route] : undefined;
  const name = PAGE_NAMES[route];
  if (parent === undefined || typeof name !== "string") return [];
  return [...parentParts(parent), { label: name }];
}
