import { Flame } from "lucide-react";

export function App() {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-6 px-6 py-16">
      <div className="flex items-center gap-3">
        <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
          <Flame className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Prunae</h1>
          <p className="text-sm text-zinc-400">Evidence-based AI pull request reviewer on Ember &amp; Cloudflare</p>
        </div>
      </div>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-6">
        <h2 className="text-sm font-medium text-zinc-200">Workspace ready</h2>
        <p className="mt-2 text-sm leading-relaxed text-zinc-400">
          Dashboard views for live staged reviews, findings, OpenDesign Cloud allowance, learned rules, and quality
          backtests are tracked in the repository epics.
        </p>
      </section>
    </main>
  );
}
