// Hover and focus feedback shared by the landing page. Movement only for
// visitors who haven't asked their device to reduce motion; colour changes
// are for everyone. Tailwind's hover: only applies on devices that can hover,
// so nothing sticks after a tap on a phone.

/** A button that lifts a little on hover or keyboard focus and presses back
 *  down on click. Add the button's own hover colour or shadow next to it. */
export const LIFT =
  "transition-[translate,scale,box-shadow,background-color,color,border-color] duration-200 ease-out motion-safe:hover:-translate-y-0.5 motion-safe:focus-visible:-translate-y-0.5 motion-safe:active:translate-y-0 motion-safe:active:scale-[0.98]";

/** An arrow inside a button marked `group/btn`: steps forward on hover. */
export const NUDGE =
  "transition-transform duration-200 ease-out motion-safe:group-hover/btn:translate-x-1 motion-safe:group-focus-visible/btn:translate-x-1";

/** A text link whose underline draws in from the left on hover or focus. */
export const UNDERLINE =
  "relative after:absolute after:inset-x-0 after:-bottom-1 after:h-px after:origin-left after:scale-x-0 after:bg-current after:transition-transform after:duration-300 after:ease-out hover:after:scale-x-100 focus-visible:after:scale-x-100";

/** A slight overshoot, for things that tilt or swing into place. */
export const SPRING = "ease-[cubic-bezier(0.34,1.56,0.64,1)]";
