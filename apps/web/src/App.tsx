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
import { ThemeProvider } from "@/lib/theme";
import { useTheme } from "@/lib/theme-context";
import { useHashView, type ViewId } from "@/lib/views";
import { OverviewView } from "@/views/overview-view";
import { RepositoriesView } from "@/views/repositories-view";
import { ReviewsView } from "@/views/reviews-view";
import { RulesView } from "@/views/rules-view";
import { SettingsView } from "@/views/settings-view";

// Recharts only ships with the Costs & Models view: keep it off the initial bundle.
const CostsModelsView = lazy(() =>
  import("@/views/costs-models-view").then((module) => ({ default: module.CostsModelsView })),
);
// Quality Lab (backtest simulator, scorecards) and the @prunae chat (AI Elements, Streamdown, Shiki) load on demand.
const QualityView = lazy(() => import("@/views/quality-view").then((module) => ({ default: module.QualityView })));
const ChatView = lazy(() => import("@/views/chat-view").then((module) => ({ default: module.ChatView })));

export interface AppProps {
  /** Auth/Ember provider options (tests inject `fetch`, `initialSession`, `client`). */
  auth?: Omit<PrunaeEmberProviderProps, "children">;
}

export function App({ auth }: AppProps) {
  return (
    <MotionConfig reducedMotion="user">
      <ThemeProvider>
        <TooltipProvider delayDuration={400} skipDelayDuration={150}>
          <PrunaeEmberProvider {...auth}>
            <AuthGate />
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

function AuthGate() {
  const { status } = useSession();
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
          <SignInView />
        ) : (
          <WorkspaceBoundary>
            <Workspace />
          </WorkspaceBoundary>
        )}
      </motion.div>
    </AnimatePresence>
  );
}

interface BoundaryState {
  error: Error | null;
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
    return <WorkspaceCrashFallback error={this.state.error} onRetry={() => this.setState({ error: null })} />;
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
          The workspace hit an unexpected error while loading your organization data.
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

function Workspace() {
  const [view, setView] = useHashView();
  // Repositories → "Reviews" narrows the Reviews list to that repository.
  const [repoFilter, setRepoFilter] = useState<string | null>(null);
  // Data providers live with the workspace (not the views), so preview edits survive moving between views.
  return (
    <ReviewsDataProvider>
      <CostsDataProvider>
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
