import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { Component, lazy, Suspense, useEffect, useState, type ErrorInfo, type ReactNode } from "react";
import { SignInView } from "@/components/auth/sign-in-view";
import { PrunaeMark } from "@/components/brand/prunae-mark";
import { CostsDataProvider } from "@/components/costs/costs-data-provider";
import { AppShell } from "@/components/layout/app-shell";
import { ReviewsDataProvider } from "@/components/reviews/reviews-data-provider";
import { RulesDataProvider } from "@/components/rules/rules-data-provider";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PrunaeEmberProvider, type PrunaeEmberProviderProps } from "@/lib/ember";
import { useSession } from "@/lib/session";
import { EASE_OUT } from "@/lib/motion";
import { isModuleLoadError } from "@/lib/module-recovery";
import { ThemeProvider } from "@/lib/theme";
import { useTheme } from "@/lib/theme-context";
import { useHashView, type ViewId } from "@/lib/views";
import { OverviewView } from "@/views/overview-view";
import { RepositoriesView } from "@/views/repositories-view";
import { ReviewsView } from "@/views/reviews-view";
import { RulesView } from "@/views/rules-view";
import { SettingsView } from "@/views/settings-view";

// Costs & Models (date picker, spend tables) loads on demand: keep it off the initial bundle.
const CostsModelsView = lazy(() =>
  import("@/views/costs-models-view").then((module) => ({ default: module.CostsModelsView })),
);
// Quality Lab (backtest simulator, scorecards) and the @prunae chat (AI Elements, Streamdown, Shiki) load on demand.
const QualityView = lazy(() => import("@/views/quality-view").then((module) => ({ default: module.QualityView })));
const ChatView = lazy(() => import("@/views/chat-view").then((module) => ({ default: module.ChatView })));
// Hosted marketing landing page: opt-in only via `VITE_ENABLE_LANDING=true`, never fetched by self-hosted builds.
const LandingView = lazy(() => import("@/views/landing-view").then((module) => ({ default: module.LandingView })));

const DEFAULT_ENABLE_LANDING = import.meta.env.VITE_ENABLE_LANDING === "true";

function isSignInHash(hash: string): boolean {
  const path = hash.replace(/^#\/?/, "").split("?")[0]?.toLowerCase() ?? "";
  return path === "signin" || path === "login";
}

export interface AppProps {
  /** Auth/Ember provider options (tests inject `fetch`, `initialSession`, `client`). */
  auth?: Omit<PrunaeEmberProviderProps, "children">;
  /** Show the public landing page to signed-out visitors. Default: `VITE_ENABLE_LANDING === "true"` (off for self-hosters). */
  enableLanding?: boolean;
}

export function App({ auth, enableLanding = DEFAULT_ENABLE_LANDING }: AppProps) {
  return (
    <MotionConfig reducedMotion="user">
      <ThemeProvider>
        <TooltipProvider delayDuration={400} skipDelayDuration={150}>
          <PrunaeEmberProvider {...auth}>
            <AuthGate enableLanding={enableLanding} />
          </PrunaeEmberProvider>
          <ThemedToaster />
        </TooltipProvider>
      </ThemeProvider>
    </MotionConfig>
  );
}

function ThemedToaster() {
  const { theme } = useTheme();
  return <Toaster position="bottom-right" theme={theme} />;
}

function AuthGate({ enableLanding }: { enableLanding: boolean }) {
  const { status, user, activeOrg } = useSession();
  const workspaceKey = JSON.stringify([user?.id, activeOrg?.id]);

  // Clear any `#/signin` hash once authenticated so a subsequent sign-out returns to the landing page.
  useEffect(() => {
    if (!enableLanding || status !== "signed-in" || typeof window === "undefined") return;
    if (isSignInHash(window.location.hash)) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
  }, [enableLanding, status]);

  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={status}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0, transition: { duration: 0.12, ease: EASE_OUT } }}
        transition={{ duration: 0.2, ease: EASE_OUT }}
      >
        {status === "loading" ? (
          <BootScreen />
        ) : status === "signed-out" ? (
          <SignedOutGate enableLanding={enableLanding} />
        ) : (
          <WorkspaceBoundary>
            <Workspace key={workspaceKey} workspaceKey={workspaceKey} />
          </WorkspaceBoundary>
        )}
      </motion.div>
    </AnimatePresence>
  );
}

function SignedOutGate({ enableLanding }: { enableLanding: boolean }) {
  const [showSignIn, setShowSignIn] = useState(() =>
    typeof window === "undefined" ? false : isSignInHash(window.location.hash),
  );

  useEffect(() => {
    if (!enableLanding || typeof window === "undefined") return;
    const onHashChange = () => setShowSignIn(isSignInHash(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [enableLanding]);

  const showLanding = enableLanding && !showSignIn;

  const openSignIn = () => {
    if (typeof window !== "undefined") window.location.hash = "#/signin";
    setShowSignIn(true);
  };

  const openLanding = () => {
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
    setShowSignIn(false);
  };

  if (!showLanding) {
    return <SignInView onBack={enableLanding ? openLanding : undefined} />;
  }

  return (
    <LandingBoundary
      fallback={(reset) => (
        <SignInView
          onBack={
            enableLanding
              ? () => {
                  reset();
                  openLanding();
                }
              : undefined
          }
        />
      )}
    >
      <Suspense fallback={<BootScreen />}>
        <LandingView onSignIn={openSignIn} />
      </Suspense>
    </LandingBoundary>
  );
}

interface BoundaryState {
  error: Error | null;
}

/** Prevents a failed lazy landing chunk load from blanking the page; falls back cleanly to sign-in with retry. */
class LandingBoundary extends Component<
  { children: ReactNode; fallback: (reset: () => void) => ReactNode },
  BoundaryState
> {
  override state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Prunae landing chunk failed to load:", error, info.componentStack);
  }

  override render() {
    return this.state.error ? this.props.fallback(() => this.setState({ error: null })) : this.props.children;
  }
}

class WorkspaceBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  override state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Prunae workspace error:", error, info.componentStack);
  }

  override render() {
    if (!this.state.error) return this.props.children;
    const retry = () => {
      // React.lazy caches rejected imports for the lifetime of the page.
      if (isModuleLoadError(this.state.error)) window.location.reload();
      else this.setState({ error: null });
    };
    return <WorkspaceCrashFallback error={this.state.error} onRetry={retry} />;
  }
}

function WorkspaceCrashFallback({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { signOut } = useSession();
  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-6 text-foreground">
      <div className="w-full max-w-md space-y-4 rounded-xl border border-border bg-card p-6">
        <div className="flex items-center gap-2.5">
          <PrunaeMark size="sm" />
          <h1 className="text-[15px] font-semibold tracking-tight">Something went wrong</h1>
        </div>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {isModuleLoadError(error)
            ? "This view couldn’t load. Check your connection and try again to reload the page."
            : "The workspace hit an unexpected error while loading your organization data."}
        </p>
        <p className="rounded-md border border-border bg-background px-3 py-2 font-mono text-[11.5px] text-muted-foreground break-words">
          {error.message || "Unknown error"}
        </p>
        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void signOut().then(() => window.location.reload());
            }}
          >
            Sign out
          </Button>
          <Button type="button" size="sm" onClick={onRetry}>
            Try again
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Shown while the session probe runs; appears only if it takes long enough to notice (no flash on fast loads). */
function BootScreen() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 250);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="flex min-h-svh items-center justify-center" aria-busy="true" aria-label="Loading Prunae">
      {visible ? (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.2, ease: EASE_OUT }}>
          <PrunaeMark size="lg" />
        </motion.div>
      ) : null}
    </div>
  );
}

function Workspace({ workspaceKey }: { workspaceKey: string }) {
  const [view, setView] = useHashView();
  const filterKey = `prunae:reviews:repo:${workspaceKey}`;
  const [repoFilter, setRepoFilterState] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem(filterKey);
    } catch {
      return null;
    }
  });
  function setRepoFilter(repo: string | null) {
    setRepoFilterState(repo);
    try {
      if (repo === null) sessionStorage.removeItem(filterKey);
      else sessionStorage.setItem(filterKey, repo);
    } catch {
      // Keep filtering in memory when the browser blocks storage.
    }
  }

  // Data providers live with the workspace (not the views), so preview edits survive moving between views.
  return (
    <ReviewsDataProvider>
      <CostsDataProvider active={view === "overview" || view === "costs"}>
        <RulesDataProvider>
          <AppShell view={view} onNavigate={setView}>
            <ViewContent
              view={view}
              repoFilter={repoFilter}
              onRepoFilterChange={setRepoFilter}
              onOpenReviews={(repo) => {
                setRepoFilter(repo);
                setView("reviews");
              }}
            />
          </AppShell>
        </RulesDataProvider>
      </CostsDataProvider>
    </ReviewsDataProvider>
  );
}

function ViewContent({
  view,
  repoFilter,
  onRepoFilterChange,
  onOpenReviews,
}: {
  view: ViewId;
  repoFilter: string | null;
  onRepoFilterChange: (repo: string | null) => void;
  onOpenReviews: (repo: string) => void;
}) {
  switch (view) {
    case "overview":
      return <OverviewView />;
    case "reviews":
      return <ReviewsView repoFilter={repoFilter} onRepoFilterChange={onRepoFilterChange} />;
    case "repositories":
      return <RepositoriesView onOpenReviews={onOpenReviews} />;
    case "rules":
      return <RulesView />;
    case "costs":
      return (
        <Suspense fallback={null}>
          <CostsModelsView />
        </Suspense>
      );
    case "quality":
      return (
        <Suspense fallback={null}>
          <QualityView />
        </Suspense>
      );
    case "chat":
      return (
        <Suspense fallback={null}>
          <ChatView />
        </Suspense>
      );
    case "settings":
      return <SettingsView />;
  }
}
