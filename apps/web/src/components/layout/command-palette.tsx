import { Building2, Check, Github, LogOut, Moon, PanelLeft, Sun } from "lucide-react";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import { useSession } from "@/lib/session";
import { useTheme } from "@/lib/theme-context";
import { GITHUB_APP_INSTALL_URL, VIEW_ICONS, VIEWS, type ViewId } from "@/lib/views";

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNavigate: (view: ViewId) => void;
  onToggleSidebar: () => void;
}

/**
 * The ⌘K palette. Opens and closes with no animation (see `.prunae-palette` in `index.css`): it is a keyboard
 * surface used many times a day, and any motion would read as latency.
 */
export function CommandPalette({ open, onOpenChange, onNavigate, onToggleSidebar }: CommandPaletteProps) {
  const { orgs, activeOrg, setActiveOrg, signOut } = useSession();
  const { theme, toggleTheme } = useTheme();

  const run = (action: () => void) => {
    onOpenChange(false);
    action();
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Command palette"
      description="Jump to a view, switch organization or run an action"
      showCloseButton={false}
      className="prunae-palette top-[18%] translate-y-0 gap-0 border-border/80 bg-popover shadow-2xl sm:max-w-[560px]"
    >
      <CommandInput placeholder="Type a command or search…" />
      <CommandList className="max-h-[360px]">
        <CommandEmpty>No results.</CommandEmpty>
        <CommandGroup heading="Navigate">
          {VIEWS.map((view) => {
            const Icon = VIEW_ICONS[view.id];
            return (
              <CommandItem key={view.id} value={`go ${view.label}`} onSelect={() => run(() => onNavigate(view.id))}>
                <Icon />
                <span>{view.label}</span>
                <CommandShortcut className="font-mono tracking-normal">G {view.shortcut}</CommandShortcut>
              </CommandItem>
            );
          })}
        </CommandGroup>
        {orgs.length > 1 ? (
          <>
            <CommandSeparator />
            <CommandGroup heading="Switch organization">
              {orgs.map((org) => (
                <CommandItem
                  key={org.id}
                  value={`org ${org.name} ${org.slug}`}
                  onSelect={() => run(() => setActiveOrg(org.id))}
                >
                  <Building2 />
                  <span>{org.name}</span>
                  {org.id === activeOrg?.id ? <Check className="ml-auto text-ember" aria-label="Active" /> : null}
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        ) : null}
        <CommandSeparator />
        <CommandGroup heading="Actions">
          <CommandItem value="toggle theme dark light" onSelect={() => run(toggleTheme)}>
            {theme === "dark" ? <Sun /> : <Moon />}
            <span>{theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}</span>
          </CommandItem>
          <CommandItem value="toggle sidebar collapse expand" onSelect={() => run(onToggleSidebar)}>
            <PanelLeft />
            <span>Toggle sidebar</span>
            <CommandShortcut className="font-mono tracking-normal">[</CommandShortcut>
          </CommandItem>
          <CommandItem
            value="install github app prunae"
            onSelect={() => run(() => window.open(GITHUB_APP_INSTALL_URL, "_blank", "noopener,noreferrer"))}
          >
            <Github />
            <span>Install @prunae GitHub App</span>
          </CommandItem>
          <CommandItem value="sign out log out" onSelect={() => run(() => void signOut())}>
            <LogOut />
            <span>Sign out</span>
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
