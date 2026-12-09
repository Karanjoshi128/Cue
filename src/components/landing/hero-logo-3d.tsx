"use client";

import { useEffect, useRef, useState, type DetailedHTMLProps, type HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

// <model-viewer> is a custom element; its settings are plain attributes.
declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "model-viewer": DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & { [attribute: string]: unknown };
    }
  }
}

/** Same camera as the still render, so the swap from still to 3D doesn't jump. */
const REST_YAW = -22;
const REST_PITCH = 82;
const orbit = (yaw: number, pitch: number) => `${yaw.toFixed(1)}deg ${pitch.toFixed(1)}deg auto`;

type ViewerElement = HTMLElement & { cameraOrbit: string };

/**
 * The Cue mark in 3D, set into the hero headline. Everyone first gets a still
 * render (part of the HTML, so nothing waits on it). On wide screens, once the
 * browser is idle, Google's model-viewer (bundled with Cue's own files, no
 * outside CDN) loads and the live model fades in over the still: it turns to
 * follow the pointer and sways gently when the pointer rests. Phones, and
 * visitors who ask for reduced motion, keep the still.
 */
export function HeroLogo3D({ className }: { className?: string }) {
  const [live, setLive] = useState(false);
  const [shown, setShown] = useState(false);
  const viewer = useRef<ViewerElement | null>(null);

  // Load the viewer only where it's worth it, after the page's own loading.
  useEffect(() => {
    const wide = window.matchMedia("(min-width: 1024px)").matches;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!wide || calm) return;
    let cancelled = false;
    const start = () => {
      import("@google/model-viewer")
        .then(() => !cancelled && setLive(true))
        .catch(() => {}); // the still stays
    };
    if ("requestIdleCallback" in window) {
      const id = window.requestIdleCallback(start, { timeout: 2500 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(id);
      };
    }
    const id = setTimeout(start, 1200);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, []);

  // Fade in once the model has loaded; then follow the pointer, or sway.
  useEffect(() => {
    const el = viewer.current;
    if (!live || !el) return;
    const onLoad = () => setShown(true);
    el.addEventListener("load", onLoad);

    let lastMove = 0;
    let swing = 1;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      lastMove = performance.now();
      const box = el.getBoundingClientRect();
      const dx = (e.clientX - (box.left + box.width / 2)) / window.innerWidth;
      const dy = (e.clientY - (box.top + box.height / 2)) / window.innerHeight;
      const yaw = REST_YAW + Math.max(-1, Math.min(1, dx * 1.6)) * 30;
      const pitch = REST_PITCH - Math.max(-1, Math.min(1, dy * 1.6)) * 12;
      el.cameraOrbit = orbit(yaw, pitch);
    };
    const sway = setInterval(() => {
      if (performance.now() - lastMove < 2500) return;
      swing = -swing;
      el.cameraOrbit = orbit(REST_YAW + swing * 18, REST_PITCH);
    }, 2600);
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      el.removeEventListener("load", onLoad);
      window.removeEventListener("pointermove", onMove);
      clearInterval(sway);
    };
  }, [live]);

  return (
    <span aria-hidden className={cn("pointer-events-none relative inline-block select-none", className)}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a tiny inline still; next/image adds nothing here */}
      <img
        src="/brand/3d/cue-logo-poster.webp"
        alt=""
        width={320}
        height={320}
        className={cn("size-full transition-opacity duration-500", shown && "opacity-0")}
      />
      {live && (
        <model-viewer
          ref={viewer}
          src="/brand/3d/cue-logo.glb"
          camera-orbit={orbit(REST_YAW, REST_PITCH)}
          field-of-view="24deg"
          interpolation-decay="160"
          environment-image="neutral"
          exposure="1.15"
          shadow-intensity="0"
          interaction-prompt="none"
          disable-zoom=""
          loading="eager"
          className={cn(
            "absolute inset-0 size-full bg-transparent opacity-0 transition-opacity duration-500 [--poster-color:transparent]",
            shown && "opacity-100",
          )}
        />
      )}
    </span>
  );
}
