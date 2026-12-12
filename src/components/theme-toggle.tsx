"use client";

import { useSyncExternalStore, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { useTheme } from "next-themes";
import { Moon, Sun } from "lucide-react";
import { createBlob } from "@/lib/theme-blob";
import { cn } from "@/lib/utils";

const subscribe = () => () => {};

const BLOB_MS = 650;

/** One switch at a time, across every toggle on the page. */
let switching = false;

/**
 * Switches the theme with an ink-drop blob growing from (x, y): a View
 * Transition whose new snapshot is clipped to the blob, so the blob is the
 * live new theme rather than an overlay. Ported from the HelloTidy admin.
 *
 * The blob is redrawn on every frame through a style rule on the new snapshot
 * instead of a clip-path animation: Chromium hands clip-path animations to the
 * compositor, which stalled for ~350 ms once the blob was large. The rule
 * starts as a dot, so the new theme never shows in full before the first frame.
 */
async function switchWithBlob(apply: () => void, x: number, y: number) {
  const root = document.documentElement;
  const blob = createBlob(x, y, window.innerWidth, window.innerHeight);
  const style = document.createElement("style");
  document.head.append(style);
  const sheet = style.sheet!;
  const rule = sheet.cssRules[sheet.insertRule("::view-transition-new(root) {}")] as CSSStyleRule;
  rule.style.clipPath = blob(0);

  switching = true;
  // Stops hover/colour transitions easing inside the blob: the new theme appears as-is.
  root.setAttribute("data-theme-switching", "");
  let frame = 0;
  try {
    const transition = document.startViewTransition(() => flushSync(apply));
    await transition.ready;
    // Does nothing visible; it keeps the transition open while the blob grows.
    root.animate({ opacity: [1, 1] }, { duration: BLOB_MS, pseudoElement: "::view-transition-new(root)" });
    let start = -1;
    const draw = (now: number) => {
      if (start < 0) start = now;
      const t = (now - start) / BLOB_MS;
      rule.style.clipPath = blob(t);
      if (t < 1) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    await transition.finished;
  } catch {
    // The browser skipped the animation (e.g. tab hidden); make sure the theme still switched.
    apply();
  } finally {
    cancelAnimationFrame(frame);
    style.remove();
    root.removeAttribute("data-theme-switching");
    switching = false;
  }
}

/**
 * Light/dark switch. With `blob` (the admin panel), the new theme grows out
 * of the button as an ink-drop blob; browsers without View Transitions and
 * people who prefer reduced motion get an instant switch.
 */
export function ThemeToggle({ className, blob = false }: { className?: string; blob?: boolean }) {
  const { resolvedTheme, setTheme } = useTheme();
  // The resolved theme is only known on the client: render the light state
  // during SSR and hydration, then the real one.
  const mounted = useSyncExternalStore(subscribe, () => true, () => false);
  const isDark = mounted && resolvedTheme === "dark";

  function toggle(e: MouseEvent<HTMLButtonElement>) {
    if (switching) return;
    const next = isDark ? "light" : "dark";
    // next-themes puts the class on <html> in an effect, which can land after
    // the View Transition takes its "new" snapshot, so set it here directly too.
    const apply = () => {
      const root = document.documentElement;
      root.classList.toggle("dark", next === "dark");
      root.classList.toggle("light", next === "light");
      root.style.colorScheme = next;
      setTheme(next);
    };
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!blob || !document.startViewTransition || reduceMotion) {
      setTheme(next);
      return;
    }
    // Keyboard clicks have no pointer position; the button's centre works for both.
    const box = e.currentTarget.getBoundingClientRect();
    void switchWithBlob(apply, box.left + box.width / 2, box.top + box.height / 2);
  }

  return (
    <button
      type="button"
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
      onClick={toggle}
      className={cn(
        "hover:bg-accent text-muted-foreground hover:text-foreground relative grid size-9 place-items-center overflow-hidden rounded-lg transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/30",
        className,
      )}
    >
      {/* Sun and moon swap with a small orbit, not a hard cut. */}
      <Sun
        className={cn(
          "absolute size-[1.05rem] transition-all duration-500 ease-[cubic-bezier(.2,.8,.2,1)]",
          isDark ? "translate-y-0 rotate-0 opacity-100" : "translate-y-5 rotate-90 opacity-0",
        )}
      />
      <Moon
        className={cn(
          "absolute size-[1.05rem] transition-all duration-500 ease-[cubic-bezier(.2,.8,.2,1)]",
          isDark ? "-translate-y-5 -rotate-90 opacity-0" : "translate-y-0 rotate-0 opacity-100",
        )}
      />
    </button>
  );
}
