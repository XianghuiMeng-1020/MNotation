import { useCallback, useEffect, useRef } from "react";

/**
 * Measures how long each unit card was ON SCREEN (>= 50% visible) while the tab was visible.
 * This is what Phase 2 reports as `active_ms` for an individual decision. It is a proxy for review time,
 * not a measure of attention, and it is intentionally NOT sent for Accept All (a bulk action has no per-unit time).
 */
export function useViewTimer() {
  const ms = useRef<Record<string, number>>({});
  const visible = useRef<Set<string>>(new Set());
  const observer = useRef<IntersectionObserver | null>(null);
  const els = useRef<Map<Element, string>>(new Map());

  useEffect(() => {
    const io = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = els.current.get(e.target);
        if (!id) continue;
        if (e.isIntersecting) visible.current.add(id); else visible.current.delete(id);
      }
    }, { threshold: 0.5 });
    observer.current = io;
    els.current.forEach((_id, el) => io?.observe(el));
    const tick = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      for (const id of visible.current) ms.current[id] = (ms.current[id] ?? 0) + 250;
    }, 250);
    return () => { window.clearInterval(tick); io?.disconnect(); };
  }, []);

  const register = useCallback((id: string) => (el: HTMLElement | null) => {
    if (!el) return;
    els.current.set(el, id);
    observer.current?.observe(el);
  }, []);
  const read = useCallback((id: string) => Math.min(ms.current[id] ?? 0, 3_600_000), []);
  return { register, read };
}
