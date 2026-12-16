import { LogOut, Moon, PanelLeft, Search, Sun } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useSession } from "@/lib/session";
import { EASE_OUT, INSTANT, PILL_SPRING, type InputSource } from "@/lib/motion";
import { useTheme } from "@/lib/theme-context";
import { cn } from "@/lib/utils";
import { VIEW_ICONS, VIEWS, viewMeta, type ViewId } from "@/lib/views";
import { CommandPalette } from "./command-palette";
import { OrgSwitcher } from "./org-switcher";

const SIDEBAR_KEY = "prunae-sidebar-collapsed";
const EXPANDED_WIDTH = 240;
const COLLAPSED_WIDTH = 56;

export interface AppShellProps {
  view: ViewId;
  onNavigate: (view: ViewId) => void;
  children: ReactNode;
}

function readCollapsed(): boolean {
  try {
    const stored = globalThis.localStorage?.getItem(SIDEBAR_KEY);
    if (stored === "1" || stored === "0") return stored === "1";
  } catch {
    // fall through to the viewport default
  }
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(max-width: 767px)").matches
    : false;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);

/**
 * Linear-style workspace frame: a collapsible hairline sidebar (org switcher, keyboard-navigable views, ⌘K, theme,
 * user menu), a quiet top bar and the active view.
 *
 * Motion budget: the active-view pill glides between items (shared `layoutId`, no bounce) when clicked; anything
 * driven from the keyboard (⌘K, `G` then a key, arrows, `[`) changes instantly. The sidebar width itself snaps (a
 * width tween would re-lay out the whole page every frame); only the labels fade in after expanding.
 */
export function AppShell({ view, onNavigate, children }: AppShellProps) {
  const { activeOrg, orgs, setActiveOrg, session } = useSession();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [source, setSource] = useState<InputSource>("pointer");
  const pendingG = useRef<number | null>(null);

  const navigate = useCallback(
    (next: ViewId, from: InputSource) => {
      setSource(from);
      onNavigate(next);
    },
    [onNavigate],
  );

  const toggleSidebar = useCallback((from: InputSource) => {
    setSource(from);
    setCollapsed((prev) => {
      const next = !prev;
      try {
        globalThis.localStorage?.setItem(SIDEBAR_KEY, next ? "1" : "0");
      } catch {
        // non-persistent is fine
      }
      return next;
    });
  }, []);

  // Global shortcuts: ⌘K / Ctrl+K palette, `[` sidebar, `G` then a view key, ⌥1–9 organizations.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && key === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (event.defaultPrevented || isTypingTarget(event.target)) return;
      if (event.metaKey || event.ctrlKey) return;

      if (event.altKey && /^Digit[1-9]$/.test(event.code)) {
        const org = orgs[Number(event.code.slice(5)) - 1];
        if (org) {
          event.preventDefault();
          setActiveOrg(org.id);
        }
        return;
      }
      if (event.altKey) return;

      if (key === "[") {
        event.preventDefault();
        toggleSidebar("keyboard");
        return;
      }
      if (pendingG.current !== null) {
        window.clearTimeout(pendingG.current);
        pendingG.current = null;
        const target = VIEWS.find((v) => v.shortcut.toLowerCase() === key);
        if (target) {
          event.preventDefault();
          navigate(target.id, "keyboard");
        }
        return;
      }
      if (key === "g") {
        pendingG.current = window.setTimeout(() => {
          pendingG.current = null;
        }, 900);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (pendingG.current !== null) window.clearTimeout(pendingG.current);
    };
  }, [navigate, orgs, setActiveOrg, toggleSidebar]);

  const label = viewMeta(view).label;

  return (
    <div className="flex h-svh w-full overflow-hidden bg-background text-foreground">
      <aside
        aria-label="Sidebar"
        data-collapsed={collapsed}
        style={{ width: collapsed ? COLLAPSED_WIDTH : EXPANDED_WIDTH }}
        className="flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground"
      >
        <div
          className={cn(
            "flex h-12 items-center border-b border-sidebar-border",
            collapsed ? "justify-center" : "px-2.5",
          )}
        >
          <OrgSwitcher collapsed={collapsed} />
        </div>

        <div className={cn("pt-2.5", collapsed ? "flex justify-center" : "px-2.5")}>
          <SearchButton collapsed={collapsed} onOpen={() => setPaletteOpen(true)} />
        </div>

        <SidebarNav collapsed={collapsed} view={view} source={source} onNavigate={navigate} />

        <SidebarFooter collapsed={collapsed} source={source} onToggleSidebar={() => toggleSidebar("pointer")} />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-5 text-[13px]">
          <span className="truncate text-muted-foreground">{activeOrg?.name ?? "Prunae"}</span>
          <span className="text-muted-foreground/50" aria-hidden="true">
            /
          </span>
          <span className="truncate font-medium">{label}</span>
          <span className="ml-auto">
            <ModeBadge mode={session?.mode ?? "preview"} />
          </span>
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto" aria-label={label}>
          <motion.div
            key={view}
            initial={source === "keyboard" ? false : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18, ease: EASE_OUT }}
            className="mx-auto w-full max-w-6xl px-5 py-8 md:px-8"
          >
            {children}
          </motion.div>
        </main>
      </div>

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        onNavigate={(next) => navigate(next, "keyboard")}
        onToggleSidebar={() => toggleSidebar("keyboard")}
      />
    </div>
  );
}

/* ----------------------------------------------------------------------------------------------------------------- */

function SearchButton({ collapsed, onOpen }: { collapsed: boolean; onOpen: () => void }) {
  const button = (
    <button
      type="button"
      onClick={onOpen}
      aria-label="Search and run commands"
      aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"}
      className={cn(
        "pressable flex h-8 items-center gap-2 rounded-md border border-sidebar-border bg-background/40 text-[13px] text-muted-foreground outline-none transition-colors duration-150 hover:border-border hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring/60",
        collapsed ? "w-9 justify-center" : "w-full px-2.5",
      )}
    >
      <Search className="size-3.5 shrink-0" aria-hidden="true" />
      {collapsed ? null : (
        <>
          <span className="flex-1 text-left">Search…</span>
          <kbd className="rounded border border-sidebar-border px-1 font-mono text-[10px] leading-4 tracking-tight">
            {isMac ? "⌘K" : "Ctrl K"}
          </kbd>
        </>
      )}
    </button>
  );
  if (!collapsed) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="right">Search {isMac ? "⌘K" : "Ctrl K"}</TooltipContent>
    </Tooltip>
  );
}

function SidebarNav({
  collapsed,
  view,
  source,
  onNavigate,
}: {
  collapsed: boolean;
  view: ViewId;
  source: InputSource;
  onNavigate: (view: ViewId, from: InputSource) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);

  // Roving focus: ↑/↓ (and Home/End) move between items; Enter/Space activate (native button behavior).
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const items = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-nav-item]") ?? []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (index === -1) return;
    const nextIndex =
      event.key === "ArrowDown"
        ? (index + 1) % items.length
        : event.key === "ArrowUp"
          ? (index - 1 + items.length) % items.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? items.length - 1
              : -1;
    if (nextIndex === -1) return;
    event.preventDefault();
    items[nextIndex]?.focus();
  };

  return (
    <nav aria-label="Main" className="mt-3 flex-1 overflow-y-auto px-2.5">
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- roving focus for the nav list */}
      <ul ref={listRef} className="flex flex-col gap-0.5" onKeyDown={onKeyDown}>
        {VIEWS.map((item) => {
          const Icon = VIEW_ICONS[item.id];
          const active = item.id === view;
          const button = (
            <button
              type="button"
              data-nav-item=""
              aria-current={active ? "page" : undefined}
              aria-label={collapsed ? item.label : undefined}
              onClick={(event) => onNavigate(item.id, event.detail === 0 ? "keyboard" : "pointer")}
              className={cn(
                "pressable group relative flex h-8 w-full items-center gap-2.5 rounded-md text-[13px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-sidebar-ring/60",
                collapsed ? "justify-center" : "px-2",
                active
                  ? "text-sidebar-accent-foreground"
                  : "text-sidebar-foreground/65 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground",
              )}
            >
              {active ? (
                <motion.span
                  layoutId="sidebar-active-pill"
                  aria-hidden="true"
                  className="absolute inset-0 rounded-md border border-sidebar-border bg-sidebar-accent"
                  transition={source === "keyboard" ? INSTANT : PILL_SPRING}
                />
              ) : null}
              <Icon
                className={cn("relative size-4 shrink-0", active ? "text-ember" : "text-current")}
                aria-hidden="true"
              />
              <AnimatePresence initial={false}>
                {collapsed ? null : (
                  <motion.span
                    key="label"
                    className="relative flex min-w-0 flex-1 items-center"
                    initial={source === "keyboard" ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: 0.15, ease: EASE_OUT }}
                  >
                    <span className="truncate">{item.label}</span>
                    <kbd className="ml-auto font-mono text-[10px] text-muted-foreground opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
                      G {item.shortcut}
                    </kbd>
                  </motion.span>
                )}
              </AnimatePresence>
            </button>
          );
          return (
            <li key={item.id}>
              {collapsed ? (
                <Tooltip>
                  <TooltipTrigger asChild>{button}</TooltipTrigger>
                  <TooltipContent side="right">
                    {item.label} <span className="ml-1 font-mono opacity-60">G {item.shortcut}</span>
                  </TooltipContent>
                </Tooltip>
              ) : (
                button
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function SidebarFooter({
  collapsed,
  source,
  onToggleSidebar,
}: {
  collapsed: boolean;
  source: InputSource;
  onToggleSidebar: () => void;
}) {
  return (
    <div
      className={cn(
        "flex gap-1 border-t border-sidebar-border p-2.5",
        collapsed ? "flex-col items-center" : "items-center",
      )}
    >
      <UserMenu collapsed={collapsed} />
      <ThemeToggle source={source} />
      <IconButton label={collapsed ? "Expand sidebar" : "Collapse sidebar"} shortcut="[" onClick={onToggleSidebar}>
        <PanelLeft />
      </IconButton>
    </div>
  );
}

function IconButton({
  label,
  shortcut,
  onClick,
  children,
}: {
  label: string;
  shortcut?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          onClick={onClick}
          className="pressable relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-md text-muted-foreground outline-none transition-colors duration-150 hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring/60 [&_svg]:size-4"
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">
        {label}
        {shortcut ? <span className="ml-1.5 font-mono opacity-60">{shortcut}</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

function ThemeToggle({ source }: { source: InputSource }) {
  const { theme, toggleTheme } = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <IconButton label={`Switch to ${next} theme`} onClick={toggleTheme}>
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span
          key={theme}
          className="inline-flex"
          initial={source === "keyboard" ? false : { opacity: 0, scale: 0.8, rotate: -30 }}
          animate={{ opacity: 1, scale: 1, rotate: 0 }}
          exit={{ opacity: 0, scale: 0.8, rotate: 30 }}
          transition={{ duration: 0.16, ease: EASE_OUT }}
        >
          {theme === "dark" ? <Moon /> : <Sun />}
        </motion.span>
      </AnimatePresence>
    </IconButton>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

function UserMenu({ collapsed }: { collapsed: boolean }) {
  const { user, signOut } = useSession();
  const { theme, toggleTheme } = useTheme();
  if (!user) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Account: ${user.name}`}
        className={cn(
          "pressable flex h-8 min-w-0 items-center gap-2 rounded-md text-left outline-none transition-colors duration-150 hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring/60 data-[state=open]:bg-sidebar-accent",
          collapsed ? "w-8 justify-center" : "flex-1 px-1.5",
        )}
      >
        <Avatar className="size-5 border border-sidebar-border">
          {user.image ? <AvatarImage src={user.image} alt="" /> : null}
          <AvatarFallback className="bg-sidebar-accent text-[9px] font-medium">{initials(user.name)}</AvatarFallback>
        </Avatar>
        {collapsed ? null : <span className="min-w-0 flex-1 truncate text-[13px]">{user.name}</span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-60">
        <DropdownMenuLabel className="flex flex-col gap-0.5 font-normal">
          <span className="truncate text-[13px] font-medium">{user.name}</span>
          <span className="truncate font-mono text-xs text-muted-foreground">{user.email}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem className="text-[13px]" onSelect={toggleTheme}>
          {theme === "dark" ? <Sun /> : <Moon />}
          {theme === "dark" ? "Light theme" : "Dark theme"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem className="text-[13px]" onSelect={() => void signOut()}>
          <LogOut />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ModeBadge({ mode }: { mode: "live" | "preview" }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", mode === "live" ? "bg-success" : "bg-ember")} />
      {mode === "live" ? "Live" : "Preview"}
    </span>
  );
}
