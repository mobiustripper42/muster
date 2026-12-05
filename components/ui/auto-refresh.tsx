"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Re-reads the page it sits on every `seconds`, while the tab is on screen (issue #1315). It draws
 * nothing.
 *
 * **Why this is a client component (DEC-147 rule 2).** A server page cannot ask to be drawn again:
 * only the browser can start a timer, and `router.refresh()` is how it asks Next for the page's
 * server render without a navigation, so the scroll position and everything else on the page stay.
 * That timer is all this does, which is why it is its own tiny island. A hidden tab sends nothing,
 * and coming back to it reads once straight away.
 *
 * The check-in list re-reads itself too (DEC-192) but its timer is tied to its taps, so it is not
 * this.
 */
export function AutoRefresh({ seconds }: { seconds: number }) {
  const router = useRouter();
  useEffect(() => {
    const read = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const timer = setInterval(read, seconds * 1000);
    document.addEventListener("visibilitychange", read);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [router, seconds]);
  return null;
}
