"use client";

import React, { useEffect, useRef, type MouseEvent, type ReactNode } from "react";

const returnFocusKey = "storytimeFamilyControlsReturnFocus";

export function FamilyControlsLink({ source, children }: { source: string; children: ReactNode }) {
  const link = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    function restoreFocus(event?: PageTransitionEvent) {
      const navigation = performance.getEntriesByType("navigation")[0] as
        PerformanceNavigationTiming | undefined;
      if (!event?.persisted && navigation?.type !== "back_forward") return;

      const state = window.history.state;
      if (state?.[returnFocusKey] !== source) return;

      // Consume the marker so later, unrelated navigation cannot reuse it.
      const nextState = { ...state };
      delete nextState[returnFocusKey];
      window.history.replaceState(nextState, "");

      const focused = document.activeElement;
      const fragment = document.getElementById(window.location.hash.slice(1));
      if (focused === document.body || focused === fragment) {
        link.current?.focus({ preventScroll: true });
      }
    }

    // A reconstructed document may hydrate either before or after pageshow.
    if (document.readyState === "complete") restoreFocus();
    window.addEventListener("pageshow", restoreFocus);
    return () => window.removeEventListener("pageshow", restoreFocus);
  }, [source]);

  function rememberSource(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.detail !== 0 ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }

    // Leave the anchor's native navigation and URL intact.
    window.history.replaceState({ ...window.history.state, [returnFocusKey]: source }, "");
  }

  return (
    <a href="/privacy#family-controls" onClick={rememberSource} ref={link}>
      {children}
    </a>
  );
}
