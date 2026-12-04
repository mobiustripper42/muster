import type { WrittenText } from "@core/adapters/log-channel.js";

/**
 * The texts the log channel wrote instead of sending, and the sign-in codes asked for, kept in
 * memory for the texts page, `/dev/texts` (issue #1315). One list, one order, one refresh.
 *
 * **On `globalThis`, not a module-level const**, for the reason `lastCodeByEmail` is
 * (`app/lib/auth-delivery.ts`): Next bundles the action, the tick route and the page separately, so
 * a module singleton would give each its own list and the page would read empty. A server restart
 * empties it; the terminal still has the lines.
 *
 * It is the list only. It imports nothing from `app/lib/sms.ts`, which imports it.
 */

/** The most texts kept; past it the oldest is dropped. */
export const KEPT_TEXTS_MAX = 200;

/** How often the page re-reads itself, in seconds. */
export const TEXTS_REFRESH_SECONDS = 3;

const kept: WrittenText[] = ((globalThis as { __keptTexts?: WrittenText[] }).__keptTexts ??= []);

export function keepText(text: WrittenText): void {
  kept.push(text);
  if (kept.length > KEPT_TEXTS_MAX) kept.splice(0, kept.length - KEPT_TEXTS_MAX);
}

/** What was kept, oldest first. A copy: a caller cannot reorder the list. */
export function keptTexts(): WrittenText[] {
  return [...kept];
}
