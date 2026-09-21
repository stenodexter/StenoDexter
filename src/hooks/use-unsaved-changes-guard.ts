"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * Warns before leaving a page with work in progress (unsaved form, running
 * upload). Pass the message to show, or `null` when it's safe to leave.
 *
 *  • Reload / close tab → native "Leave site?" dialog (browsers show their
 *    own text, not ours).
 *  • In-app link clicks → our message in a confirm dialog. Caught in the
 *    capture phase, before Next.js starts navigating, so "Cancel" really
 *    keeps the admin on the page.
 *
 * Programmatic navigation (router.push after a successful save) is not
 * intercepted; use `confirmLeave()` for buttons like "Cancel".
 */
export function useUnsavedChangesGuard(message: string | null) {
  const messageRef = useRef(message);
  messageRef.current = message;

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!messageRef.current) return;
      e.preventDefault();
      e.returnValue = messageRef.current;
    };

    const onClick = (e: MouseEvent) => {
      if (!messageRef.current || e.defaultPrevented || e.button !== 0) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // new tab/window
      const link = (e.target as Element | null)?.closest?.("a[href]");
      if (!(link instanceof HTMLAnchorElement) || link.target === "_blank")
        return;
      const url = new URL(link.href, location.href);
      if (url.origin !== location.origin) return; // external → beforeunload handles it
      if (url.pathname === location.pathname && url.search === location.search)
        return;
       
      if (!window.confirm(messageRef.current)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, []);

  /** For buttons that navigate away: returns true if it's OK to leave. */
  const confirmLeave = useCallback(
     
    () => !messageRef.current || window.confirm(messageRef.current),
    [],
  );

  return { confirmLeave };
}
