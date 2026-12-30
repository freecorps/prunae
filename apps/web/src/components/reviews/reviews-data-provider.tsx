import { useAction, useMutation, useQueryState } from "@freecorps/ember-react";
import { repoLayerFromRow } from "@freecorps/prunae-core/profile";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useSession } from "@/lib/session";
import {
  LIVE_REFS,
  ReviewsDataContext,
  toRepositoryRow,
  toReviewDetail,
  toReviewRow,
  type LiveReviewDoc,
  type OrgAutomation,
  type ReviewsDataValue,
} from "@/lib/use-reviews-data";
import { isRunning } from "./format";
import { advancePreview, createPreviewState, PREVIEW_ORG_PROFILE, type PreviewState } from "./preview-fixtures";
import type { FindingFeedback, ReviewDetail } from "./types";

/** Preview reviews advance on their own outside tests, so the workspace shows a Workflow moving. */
const SIMULATE = import.meta.env.MODE !== "test";
const SIMULATION_STEP_MS = 3200;

/**
 * Picks the data source for the Reviews and Repositories views: live Ember subscriptions on the active org's shard
 * when a live session has a client, the preview workspace's fixtures otherwise. Both expose the same
 * `ReviewsDataValue`, so the views never branch on the mode except to label it.
 */
export function ReviewsDataProvider({ children }: { children: ReactNode }) {
  const { session, client, activeOrg } = useSession();
  if (session?.mode === "live") {
    if (client && activeOrg && !activeOrg.id.startsWith("personal_")) {
      return (
        <LiveReviewsData key={activeOrg.shard} shard={activeOrg.shard}>
          {children}
        </LiveReviewsData>
      );
    }
    return <UnavailableReviewsData>{children}</UnavailableReviewsData>;
  }
  return <PreviewReviewsData key={activeOrg?.id ?? "preview"}>{children}</PreviewReviewsData>;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Live: `useQuery` subscriptions, pushed over the Ember WebSocket (no polling)
 * ----------------------------------------------------------------------------------------------------------------- */

/** What one repository's subscription answered so far. An error keeps the reviews that had arrived. */
interface RepoReviews {
  docs?: LiveReviewDoc[];
  error?: string;
}

function LiveReviewsData({ shard, children }: { shard: string; children: ReactNode }) {
  const repoState = useQueryState(LIVE_REFS.reposList, {}, { shard });
  const repoDocs = repoState.status === "success" ? repoState.data : undefined;
  const [reviewsByRepo, setReviewsByRepo] = useState<Record<string, RepoReviews>>({});
  const [watched, setWatched] = useState<string | null>(null);
  const detailState = useQueryState(LIVE_REFS.reviewsGet, watched ? { reviewId: watched } : "skip", { shard });
  const detailValue =
    detailState.status === "success" ? detailState.data : detailState.status === "error" ? null : undefined;
  // Ember reconciles the optimistic list with the confirmed snapshot, including on rejection.
  const update = useMutation(LIVE_REFS.updateReviewSettings, {
    shard,
    optimisticUpdate(store, { updates }) {
      const patches = new Map(updates.map(({ repoId, ...settings }) => [repoId, settings]));
      store.updateQuery(
        LIVE_REFS.reposList,
        {},
        (repos) =>
          repos.map((repo) => {
            const patch = patches.get(repo._id);
            if (!patch) return repo;
            // The budget is a repository override of the review profile (as `repos:updateReviewSettings` writes it).
            const reviewProfile =
              patch.timeBudgetSeconds !== undefined
                ? { ...repoLayerFromRow(repo).layer, "budget.time_seconds": patch.timeBudgetSeconds }
                : repo.reviewProfile;
            return { ...repo, ...patch, reviewProfile };
          }),
        { shard },
      );
    },
  });
  const feedback = useMutation(LIVE_REFS.findingFeedback, { shard });
  const snippet = useAction(LIVE_REFS.findingSnippet, { shard });
  const orgState = useQueryState(LIVE_REFS.orgDefaults, {}, { shard });
  const orgProfile = orgState.status === "success" ? orgState.data : orgState.status === "error" ? null : undefined;
  const setOrgDefaults = useMutation(LIVE_REFS.setOrgDefaults, { shard });
  const automationState = useQueryState(LIVE_REFS.automation, {}, { shard });
  const automation =
    automationState.status === "success" ? automationState.data : automationState.status === "error" ? null : undefined;
  const setAutomation = useMutation(LIVE_REFS.setAutomation, {
    shard,
    optimisticUpdate(store, patch) {
      store.updateQuery(LIVE_REFS.automation, {}, (current) => ({ ...current, ...patch }), { shard });
    },
  });
  const setRepoProfile = useMutation(LIVE_REFS.setRepoProfile, { shard });

  const onRepoReviews = useCallback((repoId: string, answer: RepoReviews) => {
    setReviewsByRepo((prev) => ({
      ...prev,
      [repoId]: answer.docs ? answer : { ...prev[repoId], ...answer },
    }));
  }, []);

  const repositories = useMemo(() => (repoDocs ?? []).map(toRepositoryRow), [repoDocs]);
  const repoNames = useMemo(() => new Map(repositories.map((r) => [r.id, r.fullName])), [repositories]);

  const reviews = useMemo(
    () =>
      repositories
        .flatMap((repo) => (reviewsByRepo[repo.id]?.docs ?? []).map((doc) => toReviewRow(doc, repo.fullName)))
        .sort((a, b) => b.startedAt - a.startedAt),
    [repositories, reviewsByRepo],
  );
  const reviewsLoading = repoState.status === "loading" || repositories.some((repo) => !reviewsByRepo[repo.id]);
  const error =
    repoState.status === "error"
      ? repoState.error.message || "Could not load the repositories."
      : (repositories.map((repo) => reviewsByRepo[repo.id]?.error).find((message) => message !== undefined) ?? null);

  const detail = useMemo<ReviewDetail | null | undefined>(() => {
    if (detailValue === undefined) return undefined;
    if (detailValue === null) return null;
    return toReviewDetail(detailValue, repoNames.get(detailValue.review.repoId) ?? "unknown/unknown");
  }, [detailValue, repoNames]);

  const value = useMemo<ReviewsDataValue>(
    () => ({
      mode: "live",
      loading: repoState.status === "loading",
      reviewsLoading,
      error,
      repositories,
      reviews,
      detailFor: (reviewId) => (reviewId === watched ? detail : undefined),
      watch: setWatched,
      updateReviewSettings: async (updates) => (await update.safe({ updates })).ok,
      sendFeedback: async (findingId, kind: FindingFeedback) => (await feedback.safe({ findingId, feedback: kind })).ok,
      loadSnippet: (findingId) => snippet({ findingId }),
      orgProfile,
      automation,
      saveAutomation: async (patch) => (await setAutomation.safe(patch)).ok,
      saveOrgProfile: async (values, repoFileOverrides) =>
        (await setOrgDefaults.safe({ values, ...(repoFileOverrides ? { repoFileOverrides } : {}) })).ok,
      saveRepoProfile: async (repoId, values) => (await setRepoProfile.safe({ repoId, values })).ok,
    }),
    [
      repoState.status,
      reviewsLoading,
      error,
      repositories,
      reviews,
      watched,
      detail,
      update,
      feedback,
      snippet,
      orgProfile,
      automation,
      setAutomation,
      setOrgDefaults,
      setRepoProfile,
    ],
  );

  return (
    <>
      {repositories.map((repo) => (
        <RepoReviewsSubscription key={repo.id} repoId={repo.id} shard={shard} onValue={onRepoReviews} />
      ))}
      <ReviewsDataContext.Provider value={value}>{children}</ReviewsDataContext.Provider>
    </>
  );
}

/** One live `reviews:listByRepo` subscription (the list query is per repository). Renders nothing. */
function RepoReviewsSubscription({
  repoId,
  shard,
  onValue,
}: {
  repoId: string;
  shard: string;
  onValue: (repoId: string, answer: RepoReviews) => void;
}) {
  const state = useQueryState(LIVE_REFS.reviewsListByRepo, { repoId }, { shard });
  const docs = state.status === "success" ? state.data : undefined;
  const error = state.status === "error" ? state.error.message || "Could not load the reviews." : undefined;
  useEffect(() => {
    if (docs) onValue(repoId, { docs });
    else if (error !== undefined) onValue(repoId, { error });
  }, [docs, error, onValue, repoId]);
  return null;
}

/** A live session without a realtime client (server render, tests): honest empty data, never preview fixtures. */
function UnavailableReviewsData({ children }: { children: ReactNode }) {
  const value = useMemo<ReviewsDataValue>(
    () => ({
      mode: "live",
      loading: false,
      reviewsLoading: false,
      error: null,
      repositories: [],
      reviews: [],
      detailFor: () => null,
      watch: () => {},
      updateReviewSettings: async () => false,
      sendFeedback: async () => false,
      loadSnippet: async () => null,
      orgProfile: null,
      automation: null,
      saveAutomation: async () => false,
      saveOrgProfile: async () => false,
      saveRepoProfile: async () => false,
    }),
    [],
  );
  return <ReviewsDataContext.Provider value={value}>{children}</ReviewsDataContext.Provider>;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Preview: fixtures in local state
 * ----------------------------------------------------------------------------------------------------------------- */

function PreviewReviewsData({ children }: { children: ReactNode }) {
  const [state, setState] = useState<PreviewState>(() => createPreviewState(Date.now()));
  const [orgProfile, setOrgProfile] = useState(PREVIEW_ORG_PROFILE);
  const [automation, setAutomation] = useState<OrgAutomation>({ autoReviewNewRepos: true, reviewDrafts: false });
  const hasRunning = state.reviews.some((r) => isRunning(r.status));

  useEffect(() => {
    if (!SIMULATE || !hasRunning) return;
    const timer = window.setInterval(() => setState((s) => advancePreview(s, Date.now())), SIMULATION_STEP_MS);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const value = useMemo<ReviewsDataValue>(
    () => ({
      mode: "preview",
      loading: false,
      reviewsLoading: false,
      error: null,
      repositories: state.repositories,
      reviews: [...state.reviews].sort((a, b) => b.startedAt - a.startedAt),
      detailFor: (reviewId) => state.details[reviewId] ?? null,
      watch: () => {},
      updateReviewSettings: async (updates) => {
        const patches = new Map(updates.map(({ repoId, ...settings }) => [repoId, settings]));
        setState((s) => ({
          ...s,
          repositories: s.repositories.map((r) => {
            const patch = patches.get(r.id);
            if (!patch) return r;
            const reviewLayer =
              patch.timeBudgetSeconds !== undefined
                ? { ...r.reviewLayer, "budget.time_seconds": patch.timeBudgetSeconds }
                : r.reviewLayer;
            return { ...r, ...patch, reviewLayer, updatedAt: Date.now() };
          }),
        }));
        return true;
      },
      orgProfile,
      automation,
      saveAutomation: async (patch) => {
        setAutomation((prev) => ({ ...prev, ...patch }));
        return true;
      },
      saveOrgProfile: async (values, repoFileOverrides) => {
        setOrgProfile((prev) => ({ values, repoFileOverrides: repoFileOverrides ?? prev.repoFileOverrides }));
        return true;
      },
      saveRepoProfile: async (repoId, values) => {
        setState((s) => ({
          ...s,
          repositories: s.repositories.map((r) =>
            r.id === repoId
              ? {
                  ...r,
                  reviewLayer: values,
                  timeBudgetSeconds: values["budget.time_seconds"] ?? 300,
                  updatedAt: Date.now(),
                }
              : r,
          ),
        }));
        return true;
      },
      loadSnippet: async () => null,
      sendFeedback: async (findingId, kind) => {
        if (kind === "dismiss") setState((s) => dismissFinding(s, findingId));
        return true;
      },
    }),
    [state, orgProfile, automation],
  );

  return <ReviewsDataContext.Provider value={value}>{children}</ReviewsDataContext.Provider>;
}

/** Marks a finding, and the other locations of the same issue, as dismissed. */
function dismissFinding(state: PreviewState, findingId: string): PreviewState {
  const details = { ...state.details };
  for (const [id, detail] of Object.entries(details)) {
    const target = detail.findings.find((f) => f.id === findingId);
    if (!target) continue;
    details[id] = {
      ...detail,
      findings: detail.findings.map((f) =>
        f.id === findingId || (target.groupKey && f.groupKey === target.groupKey)
          ? { ...f, status: "dismissed" as const, feedback: "dismiss" as const }
          : f,
      ),
    };
  }
  return { ...state, details };
}
