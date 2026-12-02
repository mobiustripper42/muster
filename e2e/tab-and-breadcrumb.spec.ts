/**
 * The tab name and the admin breadcrumb, on real pages (issue #502).
 *
 * The gate (`app/lib/page-names.test.ts`) reads the page files as text and checks the list each
 * page reads from; it cannot draw a page. This draws two: that the name in `PAGE_NAMES` reaches
 * the browser's tab through the root layout's template, and that the breadcrumb line shows on a
 * page in a menu group and not on a top page.
 *
 * The names are read from `PAGE_NAMES`, never typed here, so a rewording changes one file.
 */
import { PAGE_NAMES } from "../app/lib/page-names.js";
import { test, expect, resetAndSeed, signInAsAdmin } from "./fixtures.js";

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The tab name a route's page should carry. */
function nameOf(route: string): string {
  const name = PAGE_NAMES[route];
  expect(typeof name, `PAGE_NAMES["${route}"]`).toBe("string");
  return name as string;
}

test.describe("tab name and breadcrumb (issue #502)", () => {
  test.beforeEach(async () => {
    await resetAndSeed("reservation");
  });

  test("AC1: the tab on /admin/purchases carries the page's name", async ({ page }) => {
    await signInAsAdmin(page, "eric");
    await page.goto("/admin/purchases");
    await expect(page).toHaveTitle(new RegExp(escapeRegExp(nameOf("/admin/purchases"))));
  });

  test("AC1: the tab on /book carries the page's name", async ({ page }) => {
    await page.goto("/book");
    await expect(page).toHaveTitle(new RegExp(escapeRegExp(nameOf("/book"))));
  });

  test("AC5: a page in a menu group shows the breadcrumb", async ({ page }) => {
    await signInAsAdmin(page, "eric");
    await page.goto("/admin/purchases");
    await expect(page.getByTestId("breadcrumb")).toBeVisible();
  });

  test("AC5: a top page shows no breadcrumb", async ({ page }) => {
    await signInAsAdmin(page, "eric");
    const res = await page.goto("/admin/shifts");
    expect(res?.status()).toBe(200);
    await expect(page).toHaveURL((u) => u.pathname === "/admin/shifts");
    // Signed in as the operator, so "no breadcrumb" is about the page and not a sign-in screen.
    await expect(page.getByRole("navigation", { name: "Admin" }).first()).toBeAttached();
    await expect(page.getByTestId("breadcrumb")).toHaveCount(0);
  });
});
