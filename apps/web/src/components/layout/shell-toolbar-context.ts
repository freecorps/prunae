import { createContext } from "react";

/** The top bar's trailing slot: `app` views render their filters there instead of in a page header. */
export const ShellToolbarContext = createContext<HTMLElement | null>(null);
