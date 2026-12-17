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

export type ViewGroup = "workspace" | "configure" | "lab" | "system";

export interface ViewMeta {
  id: ViewId;
  label: string;
  /** Second key of the Linear-style `G` then `<key>` shortcut. */
  shortcut: string;
  /** Sidebar section. */
  group: ViewGroup;
  /**
   * `page`: a centred, padded column that scrolls (settings-like views). `app`: the view fills the whole area
   * edge to edge and owns its own scroll regions (master-detail tools).
   */
  layout: "page" | "app";
}

export const VIEW_GROUP_LABEL: Record<ViewGroup, string | null> = {
  workspace: null,
  configure: "Configure",
  lab: "Lab",
  system: null,
};

export const VIEWS: readonly ViewMeta[] = [
  { id: "overview", label: "Overview", shortcut: "O", group: "workspace", layout: "page" },
  { id: "reviews", label: "Reviews", shortcut: "R", group: "workspace", layout: "app" },
  // `G C` already opens Costs & Models: chat is "Ask @prunae".
  { id: "chat", label: "Ask @prunae", shortcut: "A", group: "workspace", layout: "app" },
  { id: "repositories", label: "Repositories", shortcut: "P", group: "configure", layout: "page" },
  { id: "rules", label: "Rules", shortcut: "U", group: "configure", layout: "page" },
  { id: "costs", label: "Costs & Models", shortcut: "C", group: "configure", layout: "page" },
  { id: "quality", label: "Quality Lab", shortcut: "Q", group: "lab", layout: "page" },
  { id: "settings", label: "Settings", shortcut: "S", group: "system", layout: "page" },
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
  return VIEWS.find((v) => v.id === id) ?? { id, label: id, shortcut: "", group: "workspace", layout: "page" };
}

function readHash(): ViewId {
  if (typeof window === "undefined") return "overview";
  const raw = window.location.hash.replace(/^#\/?/, "").split("?")[0] ?? "";
  return isViewId(raw) ? raw : "overview";
}

/** A query parameter of the hash route (`#/reviews?review=<id>`). */
export function readHashParam(name: string): string | null {
  if (typeof window === "undefined") return null;
  const query = window.location.hash.split("?")[1];
  return query ? new URLSearchParams(query).get(name) : null;
}

/** Deep link into a review: the Reviews view selects it on mount (`?review=<id>`). */
export function reviewHref(reviewId: string): string {
  return `#/reviews?review=${encodeURIComponent(reviewId)}`;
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
