import { Building2, Check, Github, LogOut, Moon, PanelLeft, Sun } from "lucide-react";
import { ReviewStatusGlyph } from "@/components/reviews/review-badges";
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
import { useReviewsData } from "@/lib/use-reviews-data";
import { useTheme } from "@/lib/theme-context";
import { GITHUB_APP_INSTALL_URL, VIEW_ICONS, VIEWS, type ViewId } from "@/lib/views";

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNavigate: (view: ViewId) => void;
  onToggleSidebar: () => void;
  /** Opens one review in the Reviews view. */
  onOpenReview: (reviewId: string) => void;
}

/**
 * The ⌘K palette. Opens and closes with no animation (see `.prunae-palette` in `index.css`): it is a keyboard
 * surface used many times a day, and any motion would read as latency.
 */
export function CommandPalette({ open, onOpenChange, onNavigate, onToggleSidebar, onOpenReview }: CommandPaletteProps) {
  const { reviews } = useReviewsData();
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
      <CommandList className="max-h-[380px]">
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
        {reviews.length > 0 ? (
          <>
            <CommandSeparator />
            <CommandGroup heading="Reviews">
              {reviews.slice(0, 40).map((review) => (
                <CommandItem
                  key={review.id}
                  value={`review #${review.prNumber} ${review.prTitle} ${review.repoFullName} ${review.prAuthor} ${review.id}`}
                  onSelect={() => run(() => onOpenReview(review.id))}
                >
                  <ReviewStatusGlyph review={review} />
                  <span className="font-mono text-[12px] text-muted-foreground tabular-nums">#{review.prNumber}</span>
                  <span className="min-w-0 truncate">{review.prTitle}</span>
                  <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">
                    {review.repoFullName.split("/").pop()}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        ) : null}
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
      <div className="flex items-center gap-3 border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
        <PaletteHint keys={["↑", "↓"]}>navigate</PaletteHint>
        <PaletteHint keys={["↵"]}>open</PaletteHint>
        <PaletteHint keys={["esc"]}>close</PaletteHint>
      </div>
    </CommandDialog>
  );
}

function PaletteHint({ keys, children }: { keys: readonly string[]; children: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      {keys.map((key) => (
        <kbd
          key={key}
          className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border px-1 font-mono text-[10px]"
        >
          {key}
        </kbd>
      ))}
      <span className="ml-0.5">{children}</span>
    </span>
  );
}
