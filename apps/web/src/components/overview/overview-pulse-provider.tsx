import { useQueryState } from "@freecorps/ember-react";
import { useMemo, useState, type ReactNode } from "react";
import { useSession } from "@/lib/session";
import { OverviewPulseContext, PULSE_REF, type OverviewPulseState } from "@/lib/use-overview-pulse";
import { createPreviewPulse } from "./preview-pulse";

/**
 * Picks the Overview's data source like the other providers: `overview:pulse` on the active org's shard when a live
 * session has a client, the preview workspace's deterministic series otherwise.
 */
export function OverviewPulseProvider({ children }: { children: ReactNode }) {
  const { session, client, activeOrg } = useSession();
  if (session?.mode === "live") {
    if (client && activeOrg && !activeOrg.id.startsWith("personal_")) {
      return (
        <LivePulse key={activeOrg.shard} shard={activeOrg.shard}>
          {children}
        </LivePulse>
      );
    }
    return (
      <OverviewPulseContext.Provider value={{ status: "error", pulse: null, error: "No organization selected." }}>
        {children}
      </OverviewPulseContext.Provider>
    );
  }
  return <PreviewPulse>{children}</PreviewPulse>;
}

function LivePulse({ shard, children }: { shard: string; children: ReactNode }) {
  const query = useQueryState(PULSE_REF, {}, { shard });
  const value = useMemo<OverviewPulseState>(() => {
    if (query.status === "success") return { status: "ready", pulse: query.data };
    if (query.status === "error") {
      const error = query.error as unknown;
      const message =
        error && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : "Could not load activity.";
      return { status: "error", pulse: null, error: message };
    }
    return { status: "loading", pulse: null };
  }, [query.status, query.data, query.error]);
  return <OverviewPulseContext.Provider value={value}>{children}</OverviewPulseContext.Provider>;
}

function PreviewPulse({ children }: { children: ReactNode }) {
  const [value] = useState<OverviewPulseState>(() => ({ status: "ready", pulse: createPreviewPulse(Date.now()) }));
  return <OverviewPulseContext.Provider value={value}>{children}</OverviewPulseContext.Provider>;
}
