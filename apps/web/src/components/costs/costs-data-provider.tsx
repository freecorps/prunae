import { ROUTERPLUS_MODEL } from "@freecorps/prunae-core";
import { useMutation, useQueryState } from "@freecorps/ember-react";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useSession } from "@/lib/session";
import {
  COSTS_REFS,
  CostsDataContext,
  defaultRoles,
  MODEL_ROLES,
  patchRole,
  readStoredRoles,
  ROLE_META,
  spendFromReviews,
  storeRoles,
  toCreateArgs,
  toEndpointRow,
  toUpdateArgs,
  type CostsDataValue,
  type EndpointRow,
  type LiveModelRoleDoc,
  type ModelRole,
  type MutationOutcome,
  type RoleAssignment,
} from "@/lib/use-costs-data";
import { useReviewsData } from "@/lib/use-reviews-data";
import { createPreviewCosts, endpointFromInput, type PreviewCosts } from "./preview-costs";

/** Reviews whose ledger rows feed the live spend breakdown. */
const SPEND_REVIEW_LIMIT = 20;

/**
 * Picks the data source for Costs & Models: live Ember subscriptions on the active org's shard when a live session
 * has a client, the preview workspace's fixtures otherwise. Mounted with the workspace (inside
 * `ReviewsDataProvider`), so preview edits survive navigating between views.
 */
export function CostsDataProvider({ children, active = true }: { children: ReactNode; active?: boolean }) {
  const { session, client, activeOrg } = useSession();
  const orgKey = activeOrg?.id ?? "none";
  if (session?.mode === "live") {
    if (client && activeOrg && !activeOrg.id.startsWith("personal_")) {
      return (
        <LiveCostsData key={activeOrg.shard} shard={activeOrg.shard} orgKey={orgKey} active={active}>
          {children}
        </LiveCostsData>
      );
    }
    return <UnavailableCostsData orgKey={orgKey}>{children}</UnavailableCostsData>;
  }
  return (
    <PreviewCostsData key={orgKey} orgKey={orgKey}>
      {children}
    </PreviewCostsData>
  );
}

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return fallback;
}

/** Role assignments per org, kept in this browser; defaults follow the first enabled endpoint once one exists. */
function useRoleAssignments(orgKey: string, endpoints: readonly EndpointRow[]) {
  const [stored, setStored] = useState<RoleAssignment[] | null>(() => readStoredRoles(orgKey));
  const roles = useMemo(() => stored ?? defaultRoles(endpoints), [stored, endpoints]);
  const setRole = useCallback(
    (role: ModelRole, patch: Partial<Omit<RoleAssignment, "role">>) => {
      const next = patchRole(roles, role, patch);
      storeRoles(orgKey, next);
      setStored(next);
    },
    [orgKey, roles],
  );
  const routeReviews = (endpointId: string, model: string) => {
    const next = roles.map((r) => (r.role === "review" || r.role === "critique" ? { ...r, endpointId, model } : r));
    storeRoles(orgKey, next);
    setStored(next);
  };
  return { roles, setRole, routeReviews };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Live
 * ----------------------------------------------------------------------------------------------------------------- */

function mergeServerRoles(
  serverRoles: readonly LiveModelRoleDoc[] | null | undefined,
  endpoints: readonly EndpointRow[],
): RoleAssignment[] | null {
  if (!serverRoles || serverRoles.length === 0) return null;
  const fallback = defaultRoles(endpoints);
  return MODEL_ROLES.map((role) => {
    const match = serverRoles.find((r) => r.role === role);
    const base = fallback.find((r) => r.role === role) ?? {
      role,
      endpointId: null,
      model: "",
      reasoning: ROLE_META[role].reasoning,
    };
    if (!match) return base;
    return {
      role,
      endpointId: match.endpointId ?? base.endpointId,
      model: match.model || base.model,
      reasoning: match.reasoning,
    };
  });
}

function LiveCostsData({
  shard,
  orgKey,
  children,
  active,
}: {
  shard: string;
  orgKey: string;
  children: ReactNode;
  active: boolean;
}) {
  const [watchers, setWatchers] = useState(0);
  const showSpend = active && watchers > 0;
  const endpointsState = useQueryState(COSTS_REFS.endpointsList, active ? {} : "skip", { shard });
  const usageState = useQueryState(COSTS_REFS.usageSummary, active ? {} : "skip", { shard });
  const serverRolesState = useQueryState(COSTS_REFS.endpointsGetModelRoles, active ? {} : "skip", { shard });
  const create = useMutation(COSTS_REFS.endpointsCreate, { shard });
  const update = useMutation(COSTS_REFS.endpointsUpdate, { shard });
  const remove = useMutation(COSTS_REFS.endpointsRemove, { shard });
  const clearExhausted = useMutation(COSTS_REFS.endpointsClearExhausted, { shard });
  const saveModelRoles = useMutation(COSTS_REFS.endpointsSetModelRoles, { shard });
  const { reviews } = useReviewsData();
  const [optimisticRoles, setOptimisticRoles] = useState<RoleAssignment[] | null>(null);

  const endpoints = useMemo(
    () => (endpointsState.status === "success" ? endpointsState.data.map(toEndpointRow) : []),
    [endpointsState],
  );
  const usage = useMemo(
    () => (usageState.status === "success" ? Object.fromEntries(usageState.data.map((u) => [u.endpointId, u])) : {}),
    [usageState],
  );
  const serverRoles = useMemo(
    () => (serverRolesState.status === "success" ? mergeServerRoles(serverRolesState.data, endpoints) : null),
    [endpoints, serverRolesState],
  );
  const roles = useMemo(
    () => optimisticRoles ?? serverRoles ?? defaultRoles(endpoints),
    [endpoints, optimisticRoles, serverRoles],
  );
  const setRole = useCallback(
    (role: ModelRole, patch: Partial<Omit<RoleAssignment, "role">>) => {
      const next = patchRole(roles, role, patch);
      setOptimisticRoles(next);
      storeRoles(orgKey, next);
      void saveModelRoles
        .safe({
          roles: next.map((r) => ({
            role: r.role,
            ...(r.endpointId ? { endpointId: r.endpointId } : {}),
            model: r.model,
            reasoning: r.reasoning,
          })),
        })
        .then((res) => {
          if (res.ok) setOptimisticRoles(null);
        });
    },
    [orgKey, roles, saveModelRoles],
  );

  const recentReviewIds = useMemo(() => reviews.slice(0, SPEND_REVIEW_LIMIT).map((r) => r.id), [reviews]);
  const breakdown = useQueryState(
    COSTS_REFS.usageByReviews,
    showSpend && recentReviewIds.length > 0 ? { reviewIds: recentReviewIds } : "skip",
    { shard },
  );
  const stages = breakdown.status === "success" ? breakdown.data : undefined;
  const spend = useMemo(() => spendFromReviews(stages ?? []), [stages]);
  const watchSpend = useCallback((on: boolean) => setWatchers((n) => Math.max(0, n + (on ? 1 : -1))), []);

  const outcome = useCallback(
    async (run: Promise<{ ok: true } | { ok: false; error: unknown }>, fallback: string): Promise<MutationOutcome> => {
      const result = await run;
      return result.ok ? { ok: true } : { ok: false, error: errorMessage(result.error, fallback) };
    },
    [],
  );

  const error =
    endpointsState.status === "error"
      ? errorMessage(endpointsState.error, "Could not load endpoints.")
      : usageState.status === "error"
        ? errorMessage(usageState.error, "Could not load usage.")
        : breakdown.status === "error"
          ? errorMessage(breakdown.error, "Could not load the spend breakdown.")
          : null;

  const value = useMemo<CostsDataValue>(
    () => ({
      mode: "live",
      loading: endpointsState.status === "loading",
      endpointsUnavailable: endpointsState.status === "error",
      error,
      endpoints,
      usage,
      spend,
      spendScope: `Recent ${Math.min(SPEND_REVIEW_LIMIT, recentReviewIds.length)} reviews`,
      roles,
      setRole,
      watchSpend,
      createEndpoint: (input) => outcome(create.safe(toCreateArgs(input)), "The API did not accept the endpoint."),
      updateEndpoint: (endpointId, input) =>
        outcome(update.safe(toUpdateArgs(endpointId, input)), "The API did not accept the change."),
      setEndpointEnabled: (endpointId, enabled) =>
        outcome(update.safe({ endpointId, enabled }), "The API did not accept the change."),
      removeEndpoint: (endpointId) => outcome(remove.safe({ endpointId }), "The API did not remove the endpoint."),
      clearExhausted: (endpointId) =>
        outcome(clearExhausted.safe({ endpointId }), "The API did not accept the change."),
    }),
    [
      endpointsState.status,
      error,
      endpoints,
      usage,
      spend,
      recentReviewIds.length,
      roles,
      setRole,
      watchSpend,
      outcome,
      create,
      update,
      remove,
      clearExhausted,
    ],
  );

  return <CostsDataContext.Provider value={value}>{children}</CostsDataContext.Provider>;
}

/** A live session without a realtime client (server render, tests): honest empty data, never preview fixtures. */
function UnavailableCostsData({ orgKey, children }: { orgKey: string; children: ReactNode }) {
  const { roles, setRole } = useRoleAssignments(orgKey, []);
  const value = useMemo<CostsDataValue>(() => {
    const unavailable = async (): Promise<MutationOutcome> => ({
      ok: false,
      error: "The Prunae API is not connected.",
    });
    return {
      mode: "live",
      loading: false,
      endpointsUnavailable: true,
      error: null,
      endpoints: [],
      usage: {},
      spend: [],
      spendScope: "Recent reviews",
      roles,
      setRole,
      watchSpend: () => {},
      createEndpoint: unavailable,
      updateEndpoint: unavailable,
      setEndpointEnabled: unavailable,
      removeEndpoint: unavailable,
      clearExhausted: unavailable,
    };
  }, [roles, setRole]);
  return <CostsDataContext.Provider value={value}>{children}</CostsDataContext.Provider>;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Preview
 * ----------------------------------------------------------------------------------------------------------------- */

function PreviewCostsData({ orgKey, children }: { orgKey: string; children: ReactNode }) {
  const [state, setState] = useState<PreviewCosts>(() => createPreviewCosts(Date.now()));
  const { roles, setRole, routeReviews } = useRoleAssignments(orgKey, state.endpoints);

  const value = useMemo<CostsDataValue>(() => {
    const nameTaken = (name: string, self?: string) =>
      state.endpoints.some((e) => e.name.toLowerCase() === name.trim().toLowerCase() && e.id !== self);
    return {
      mode: "preview",
      loading: false,
      endpointsUnavailable: false,
      error: null,
      endpoints: state.endpoints,
      usage: state.usage,
      spend: state.spend,
      spendScope: "Last 7 days",
      roles,
      setRole,
      watchSpend: () => {},
      createEndpoint: async (input) => {
        if (nameTaken(input.name))
          return { ok: false, error: `An endpoint named "${input.name.trim()}" already exists` };
        const id = `ep_${Date.now().toString(36)}`;
        setState((s) => ({ ...s, endpoints: [...s.endpoints, endpointFromInput(id, input, Date.now())] }));
        if (input.useForReviews) routeReviews(id, ROUTERPLUS_MODEL);
        return { ok: true };
      },
      updateEndpoint: async (endpointId, input) => {
        if (nameTaken(input.name, endpointId)) {
          return { ok: false, error: `An endpoint named "${input.name.trim()}" already exists` };
        }
        setState((s) => ({
          ...s,
          endpoints: s.endpoints.map((e) => (e.id === endpointId ? endpointFromInput(e.id, input, Date.now(), e) : e)),
        }));
        return { ok: true };
      },
      setEndpointEnabled: async (endpointId, enabled) => {
        setState((s) => ({
          ...s,
          endpoints: s.endpoints.map((e) => (e.id === endpointId ? { ...e, enabled, updatedAt: Date.now() } : e)),
        }));
        return { ok: true };
      },
      removeEndpoint: async (endpointId) => {
        setState((s) => ({
          ...s,
          endpoints: s.endpoints
            .filter((e) => e.id !== endpointId)
            .map((e) => {
              if (e.fallbackEndpointId !== endpointId) return e;
              const { fallbackEndpointId: _gone, ...rest } = e;
              return rest;
            }),
        }));
        return { ok: true };
      },
      clearExhausted: async (endpointId) => {
        setState((s) => ({
          ...s,
          endpoints: s.endpoints.map((e) => {
            if (e.id !== endpointId) return e;
            const { exhaustedUntil: _cleared, ...rest } = e;
            return rest;
          }),
        }));
        return { ok: true };
      },
    };
  }, [state, roles, setRole, routeReviews]);

  return <CostsDataContext.Provider value={value}>{children}</CostsDataContext.Provider>;
}
