import { ChevronsUpDown, Github, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { PrunaeMark } from "@/components/brand/prunae-mark";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";
import { GITHUB_APP_INSTALL_URL } from "@/lib/views";

/** Sidebar header: flame monogram + active organization, opening a menu of the user's GitHub & workspace organizations. */
export function OrgSwitcher({ collapsed }: { collapsed: boolean }) {
  const { orgs, activeOrg, setActiveOrg, session, syncGitHubOrgs } = useSession();
  const [syncing, setSyncing] = useState(false);
  const name = activeOrg?.name ?? "No organization";

  const onSync = async () => {
    if (!syncGitHubOrgs || syncing) return;
    setSyncing(true);
    try {
      const res = await syncGitHubOrgs();
      if (res.ok) {
        toast.success("Synced from GitHub", {
          description:
            res.syncedRepos > 0
              ? `Found ${res.syncedRepos} ${res.syncedRepos === 1 ? "repository" : "repositories"}.`
              : "Organizations are up to date.",
        });
      } else {
        toast.error("GitHub sync failed", { description: res.error });
      }
    } finally {
      setSyncing(false);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Organization: ${name}. Switch organization`}
        className={cn(
          "pressable flex h-9 min-w-0 items-center gap-2 rounded-md text-left outline-none transition-colors duration-150 hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring/60 data-[state=open]:bg-sidebar-accent",
          collapsed ? "w-9 justify-center" : "w-full px-1.5",
        )}
      >
        <PrunaeMark />
        {collapsed ? null : (
          <>
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-sidebar-foreground">{name}</span>
            <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="w-64">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Organizations</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={activeOrg?.id ?? ""} onValueChange={setActiveOrg}>
          {orgs.map((org, index) => (
            <DropdownMenuRadioItem key={org.id} value={org.id} className="text-[13px]">
              <span className="min-w-0 flex-1 truncate">{org.name}</span>
              {index < 9 ? (
                <DropdownMenuShortcut className="font-mono tracking-normal">⌥{index + 1}</DropdownMenuShortcut>
              ) : null}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {session?.mode === "live" && syncGitHubOrgs ? (
          <DropdownMenuItem className="text-[13px]" disabled={syncing} onSelect={() => void onSync()}>
            <RefreshCw className={cn("size-3.5", syncing && "animate-spin")} />
            {syncing ? "Syncing GitHub orgs…" : "Sync GitHub organizations"}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          className="text-[13px]"
          onSelect={() => window.open(GITHUB_APP_INSTALL_URL, "_blank", "noopener,noreferrer")}
        >
          <Plus />
          Install @prunae on GitHub
          <Github className="ml-auto" />
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
