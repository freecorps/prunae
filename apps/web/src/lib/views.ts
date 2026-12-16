import {
  BookCheck,
  Coins,
  FlaskConical,
  FolderGit2,
  GitPullRequest,
  LayoutGrid,
  type LucideIcon,
  MessagesSquare,
  Settings,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

export const VIEW_IDS = [
  "overview",
  "reviews",
  "chat",
  "repositories",
  "rules",
  "quality",
  "costs",
  "settings",
] as const;
export type ViewId = (typeof VIEW_IDS)[number];

export interface ViewMeta {
  id: ViewId;
  label: string;
  /** Second key of the Linear-style `G` then `<key>` shortcut. */
  shortcut: string;
}

export const VIEWS: readonly ViewMeta[] = [
  { id: "overview", label: "Overview", shortcut: "O" },
  { id: "reviews", label: "Reviews", shortcut: "R" },
  // `G C` already opens Costs & Models: chat is "Ask @prunae".
  { id: "chat", label: "Ask @prunae", shortcut: "A" },
  { id: "repositories", label: "Repositories", shortcut: "P" },
  { id: "rules", label: "Rules", shortcut: "U" },
  { id: "quality", label: "Quality Lab", shortcut: "Q" },
  { id: "costs", label: "Costs & Models", shortcut: "C" },
  { id: "settings", label: "Settings", shortcut: "S" },
];

export const VIEW_ICONS: Record<ViewId, LucideIcon> = {
  overview: LayoutGrid,
  reviews: GitPullRequest,
  chat: MessagesSquare,
  repositories: FolderGit2,
  rules: BookCheck,
  quality: FlaskConical,
  costs: Coins,
  settings: Settings,
};

export const GITHUB_APP_INSTALL_URL = "https://github.com/apps/prunae/installations/new";

export function isViewId(value: string): value is ViewId {
  return (VIEW_IDS as readonly string[]).includes(value);
}

export function viewMeta(id: ViewId): ViewMeta {
  return VIEWS.find((v) => v.id === id) ?? { id, label: id, shortcut: "" };
}

function readHash(): ViewId {
  if (typeof window === "undefined") return "overview";
  const raw = window.location.hash.replace(/^#\/?/, "");
  return isViewId(raw) ? raw : "overview";
}

/** The current view, mirrored in `location.hash` (`#/reviews`) so reloads and back/forward keep it. */
export function useHashView(): [ViewId, (view: ViewId) => void] {
  const [view, setViewState] = useState<ViewId>(readHash);

  useEffect(() => {
    const onHashChange = () => setViewState(readHash());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const setView = useCallback((next: ViewId) => {
    setViewState(next);
    if (typeof window !== "undefined" && readHash() !== next) {
      window.history.pushState(null, "", `#/${next}`);
    }
  }, []);

  return [view, setView];
}
