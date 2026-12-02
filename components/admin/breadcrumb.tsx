import { Fragment } from "react";
import { adminCrumb } from "../../app/lib/page-names";
import { AppLink } from "../ui/app-link";

/**
 * The admin breadcrumb line (issue #502) — where this page sits, above its heading.
 *
 * Reads `adminCrumb(route)`, which reads the menu's own lists, so the line can't drift from the
 * menu: a group page shows its group and then its name, an opened page shows the page it was
 * opened from as a link back. A top page has no parts and draws nothing. `tail` is a last plain
 * part for a page that names what is selected, such as a setup page with an item open.
 *
 * A Server Component with no script in the browser (DEC-147). `route` is typed as a string literal
 * in each page file, because the gate test reads the file's text.
 */
export function Breadcrumb({ route, tail }: { route: string; tail?: string }) {
  const parts = adminCrumb(route);
  if (parts.length === 0) return null;
  return (
    <p data-testid="breadcrumb" className="text-xs text-muted">
      {parts.map((part, i) => (
        <Fragment key={`${i}:${part.label}`}>
          {i > 0 && " / "}
          {part.href ? <AppLink href={part.href}>{part.label}</AppLink> : part.label}
        </Fragment>
      ))}
      {tail ? ` / ${tail}` : null}
    </p>
  );
}
