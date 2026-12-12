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
/** Smoothing: slow and soft for the idle motion, quicker under the visitor's hand. */
const IDLE_DECAY = 160;
const DRAG_DECAY = 60;
/** On letting go, it eases back to its resting pose at this pace... */
const RETURN_DECAY = 90;
/** ...and the idle motion waits this long, so the return isn't interrupted. */
const RETURN_MS = 1100;

type ViewerElement = HTMLElement & { cameraOrbit: string; getCameraOrbit(): { theta: number; phi: number } };

/**
 * The Cue mark in 3D, set into the hero headline. Everyone first gets a still
 * render (part of the HTML, so nothing waits on it). On wide screens, once the
 * browser is idle, Google's model-viewer (bundled with Cue's own files, no
 * outside CDN) loads and the live model fades in over the still. Visitors can
 * drag it round in any direction, and it eases back to its resting pose when
 * let go; left alone, it turns to follow the pointer and sways gently when the
 * pointer rests. Phones, and visitors who ask for
 * reduced motion, keep the still.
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

  // Fade in once the model has loaded. Left alone, it follows the pointer or
  // sways; dragging turns it any way, and letting go sends it back to rest.
  useEffect(() => {
    const el = viewer.current;
    if (!live || !el) return;
    const onLoad = () => {
      setShown(true);
      // The logo is decorative (inside the heading, hidden from screen
      // readers), so keep its drag surface out of the keyboard's tab order.
      el.shadowRoot?.querySelectorAll("[tabindex]").forEach((n) => n.setAttribute("tabindex", "-1"));
    };
    el.addEventListener("load", onLoad);

    let dragging = false;
    let releasedAt = -Infinity;
    let lastMove = 0;
    let swing = 1;
    // Whole turns the visitor has spun it, so the way back (and the idle
    // motion after it) takes the short way instead of unwinding every turn.
    let turns = 0;
    const restYaw = () => REST_YAW + 360 * turns;
    const resting = () => !dragging && performance.now() - releasedAt > RETURN_MS;
    const setDecay = (v: number) => el.setAttribute("interpolation-decay", String(v));
    const onDown = () => {
      dragging = true;
      setDecay(DRAG_DECAY);
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      releasedAt = performance.now();
      const yaw = (el.getCameraOrbit().theta * 180) / Math.PI;
      turns = Math.round((yaw - REST_YAW) / 360);
      setDecay(RETURN_DECAY);
      el.cameraOrbit = orbit(restYaw(), REST_PITCH);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || !resting()) return;
      setDecay(IDLE_DECAY);
      lastMove = performance.now();
      const box = el.getBoundingClientRect();
      const dx = (e.clientX - (box.left + box.width / 2)) / window.innerWidth;
      const dy = (e.clientY - (box.top + box.height / 2)) / window.innerHeight;
      const yaw = restYaw() + Math.max(-1, Math.min(1, dx * 1.6)) * 30;
      const pitch = REST_PITCH - Math.max(-1, Math.min(1, dy * 1.6)) * 12;
      el.cameraOrbit = orbit(yaw, pitch);
    };
    const sway = setInterval(() => {
      if (!resting() || performance.now() - lastMove < 2500) return;
      setDecay(IDLE_DECAY);
      swing = -swing;
      el.cameraOrbit = orbit(restYaw() + swing * 18, REST_PITCH);
    }, 2600);
    el.addEventListener("pointerdown", onDown);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      el.removeEventListener("load", onLoad);
      el.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("pointermove", onMove);
      clearInterval(sway);
    };
  }, [live]);

  return (
    <span aria-hidden className={cn("relative inline-block select-none", className)}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a tiny inline still; next/image adds nothing here */}
      <img
        src="/brand/3d/cue-logo-poster.webp"
        alt=""
        width={320}
        height={320}
        className={cn("pointer-events-none size-full transition-opacity duration-500", shown && "opacity-0")}
      />
      {live && (
        <model-viewer
          ref={viewer}
          src="/brand/3d/cue-logo.glb"
          camera-orbit={orbit(REST_YAW, REST_PITCH)}
          field-of-view="24deg"
          interpolation-decay={IDLE_DECAY}
          environment-image="neutral"
          exposure="1.15"
          shadow-intensity="0"
          camera-controls=""
          orbit-sensitivity="0.4"
          min-camera-orbit="auto 0deg auto"
          max-camera-orbit="auto 180deg auto"
          interaction-prompt="none"
          disable-zoom=""
          disable-pan=""
          disable-tap=""
          touch-action="pan-y"
          loading="eager"
          className={cn(
            "absolute inset-0 size-full cursor-grab bg-transparent opacity-0 transition-opacity duration-500 [--poster-color:transparent] active:cursor-grabbing",
            shown && "opacity-100",
          )}
        >
          {/* An empty slot replaces model-viewer's default loading bar, a thin
              line across the top of the logo while the model downloads. */}
          <div slot="progress-bar" />
        </model-viewer>
      )}
    </span>
  );
}
