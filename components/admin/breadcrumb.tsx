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
  // The last part is the page you are on: the `tail` when one is given, else the last part.
  const lastIndex = tail ? -1 : parts.length - 1;
  return (
    <nav aria-label="Breadcrumb" data-testid="breadcrumb" className="text-xs text-muted">
      {parts.map((part, i) => (
        <Fragment key={`${i}:${part.label}`}>
          {i > 0 && " / "}
          {part.href ? (
            // The padding and the matching negative margin widen the hit area without moving the
            // line or changing its height.
            <AppLink
              href={part.href}
              className="-my-1.5 inline-block py-1.5 text-accent"
              aria-current={i === lastIndex ? "page" : undefined}
            >
              {part.label}
            </AppLink>
          ) : (
            <span aria-current={i === lastIndex ? "page" : undefined}>{part.label}</span>
          )}
        </Fragment>
      ))}
      {tail ? (
        <>
          {" / "}
          <span aria-current="page">{tail}</span>
        </>
      ) : null}
    </nav>
  );
}
