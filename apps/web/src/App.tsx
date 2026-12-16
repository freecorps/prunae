import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { lazy, Suspense, useEffect, useState } from "react";
import { SignInView } from "@/components/auth/sign-in-view";
import { PrunaeMark } from "@/components/brand/prunae-mark";
import { CostsDataProvider } from "@/components/costs/costs-data-provider";
import { AppShell } from "@/components/layout/app-shell";
import { ReviewsDataProvider } from "@/components/reviews/reviews-data-provider";
import { RulesDataProvider } from "@/components/rules/rules-data-provider";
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
        {status === "loading" ? <BootScreen /> : status === "signed-out" ? <SignInView /> : <Workspace />}
      </motion.div>
    </AnimatePresence>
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
