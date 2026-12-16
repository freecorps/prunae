import { BookCheck, Coins, FolderGit2, GitPullRequest, Settings } from "lucide-react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { useEffect, useState } from "react";
import { SignInView } from "@/components/auth/sign-in-view";
import { PrunaeMark } from "@/components/brand/prunae-mark";
import { AppShell } from "@/components/layout/app-shell";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PrunaeEmberProvider, type PrunaeEmberProviderProps } from "@/lib/ember";
import { useSession } from "@/lib/session";
import { EASE_OUT } from "@/lib/motion";
import { ThemeProvider } from "@/lib/theme";
import { useTheme } from "@/lib/theme-context";
import { useHashView, type ViewId } from "@/lib/views";
import { OverviewView } from "@/views/overview-view";
import { PlaceholderView } from "@/views/placeholder-view";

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
  return (
    <AppShell view={view} onNavigate={setView}>
      <ViewContent view={view} />
    </AppShell>
  );
}

function ViewContent({ view }: { view: ViewId }) {
  switch (view) {
    case "overview":
      return <OverviewView />;
    case "reviews":
      return (
        <PlaceholderView
          title="Reviews"
          description="Live staged reviews and their findings, as they run."
          icon={GitPullRequest}
          issue="#23"
          points={[
            "Real-time Workflow stage progress per pull request",
            "Findings with diff evidence, severity and verdicts",
            "Stage diagnostics, retries and hedged calls",
          ]}
        />
      );
    case "repositories":
      return (
        <PlaceholderView
          title="Repositories"
          description="Repositories the GitHub App can see, and how Prunae reviews each one."
          icon={FolderGit2}
          issue="#23"
          points={["Auto-review toggles and path filters", "Per-repository review history"]}
        />
      );
    case "rules":
      return (
        <PlaceholderView
          title="Rules"
          description="Learned and written review rules for this organization."
          icon={BookCheck}
          issue="#24"
          points={["Rules learned from accepted and dismissed findings", "Hand-written rules scoped to paths"]}
        />
      );
    case "costs":
      return (
        <PlaceholderView
          title="Costs & Models"
          description="LLM endpoints, per-stage models and OpenDesign Cloud allowance."
          icon={Coins}
          issue="#24"
          points={["Rolling 5h / 7d allowance gauge", "Per-stage model routing and credit multipliers"]}
        />
      );
    case "settings":
      return (
        <PlaceholderView
          title="Settings"
          description="Organization, members and integrations."
          icon={Settings}
          issue="#24"
          points={["LLM endpoints and keys", "Members, roles and the GitHub App installation"]}
        />
      );
  }
}
