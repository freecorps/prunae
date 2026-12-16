import type { Transition } from "motion/react";

/** Strong ease-out for entering/exiting UI (matches `--ease-out-strong`). */
export const EASE_OUT = [0.23, 1, 0.32, 1] as const;
/** Strong ease-in-out for elements moving on screen (matches `--ease-in-out-strong`). */
export const EASE_IN_OUT = [0.77, 0, 0.175, 1] as const;

/** Shared-layout indicator (nav pill, plan selection): critically damped, no bounce, settles in ~220ms. */
export const PILL_SPRING: Transition = { type: "spring", duration: 0.22, bounce: 0 };

/** Nothing moves: keyboard-initiated changes apply instantly. */
export const INSTANT: Transition = { duration: 0 };

/** Where a navigation came from. Keyboard-driven changes never animate. */
export type InputSource = "pointer" | "keyboard";
