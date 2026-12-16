import { useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ShellToolbarContext } from "./shell-toolbar-context";

/**
 * Renders its children into the shell's top bar, next to the breadcrumb. Outside the shell (tests, isolated
 * renders) it renders in place, so a view never loses its controls.
 */
export function ShellToolbar({ children }: { children: ReactNode }) {
  const target = useContext(ShellToolbarContext);
  if (!target) return <div className="flex min-w-0 items-center gap-2">{children}</div>;
  return createPortal(children, target);
}
