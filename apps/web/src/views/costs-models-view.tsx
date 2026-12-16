import { Gauge, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { AllowancePanel } from "@/components/costs/allowance-gauges";
import { EndpointDialog } from "@/components/costs/endpoint-dialog";
import { EndpointsTable } from "@/components/costs/endpoints-table";
import { ModelRoles } from "@/components/costs/model-roles";
import { SpendBreakdown } from "@/components/costs/spend-breakdown";
import { useNow } from "@/components/reviews/use-now";
import { Button } from "@/components/ui/button";
import { useCostsDataWithSpend, type EndpointRow } from "@/lib/use-costs-data";
import { ViewHeader } from "./placeholder-view";

/** A fresh `key` per opening resets the form; closing keeps it so the dialog can animate out. */
interface DialogState {
  open: boolean;
  key: number;
  endpoint?: EndpointRow;
}

/**
 * Costs & Models: OpenDesign Cloud allowance (rolling 5h, plan-aligned 7d), where the spend goes by stage and model,
 * the org's LLM endpoints and which model each pipeline role runs on.
 */
export function CostsModelsView() {
  const data = useCostsDataWithSpend();
  const [dialog, setDialog] = useState<DialogState>({ open: false, key: 0 });
  // Reset countdowns tick once a minute; nothing else here is time-based.
  const now = useNow(true, 60_000);

  const allowanceEndpoints = data.endpoints.filter((e) => e.provider === "opendesign" && e.planId !== undefined);

  return (
    <div className="space-y-6">
      <div className="flex items-end justify-between gap-4">
        <ViewHeader
          title="Costs & Models"
          description="LLM endpoints, per-role models and OpenDesign Cloud allowance."
        />
        <div className="mb-0.5 flex shrink-0 items-center gap-2">
          {data.mode === "live" ? (
            <span
              title="Data source"
              className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 font-mono text-[10.5px] tracking-wide text-muted-foreground uppercase"
            >
              <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
              Live
            </span>
          ) : null}
          <Button
            type="button"
            size="sm"
            className="pressable h-7 gap-1.5 px-2.5 text-[12.5px]"
            onClick={() => setDialog((d) => ({ open: true, key: d.key + 1 }))}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Add endpoint
          </Button>
        </div>
      </div>

      {data.error ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-[12.5px]">
          {data.error}
        </p>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          {allowanceEndpoints.length > 0 ? (
            allowanceEndpoints.map((endpoint) => (
              <AllowancePanel key={endpoint.id} endpoint={endpoint} usage={data.usage[endpoint.id]} now={now} />
            ))
          ) : (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-6 py-10 text-center">
              <Gauge className="size-4 text-muted-foreground" aria-hidden="true" />
              <p className="text-[13px] font-medium">No OpenDesign Cloud plan connected</p>
              <p className="max-w-sm text-[12.5px] text-muted-foreground">
                Add an OpenDesign Cloud endpoint with its plan to track the rolling 5-hour and 7-day allowance.
              </p>
            </div>
          )}
        </div>
        <SpendBreakdown spend={data.spend} scope={data.spendScope} />
      </div>

      <Section title="Endpoints" description="Where Prunae sends LLM calls, and how many may run at once.">
        <EndpointsTable
          endpoints={data.endpoints}
          usage={data.usage}
          loading={data.loading}
          emptyLabel={
            data.mode === "live" ? "No endpoints yet. Add one to start reviewing." : "No endpoints in this workspace."
          }
          onEdit={(endpoint) => setDialog((d) => ({ open: true, key: d.key + 1, endpoint }))}
          onToggle={data.setEndpointEnabled}
          onRemove={data.removeEndpoint}
        />
      </Section>

      <Section
        title="Model roles"
        description="Judgement roles think; mechanical work never does. Saved for this workspace in this browser."
      >
        <ModelRoles roles={data.roles} endpoints={data.endpoints} onChange={data.setRole} />
      </Section>

      <EndpointDialog
        key={dialog.key}
        open={dialog.open}
        onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
        {...(dialog.endpoint ? { endpoint: dialog.endpoint } : {})}
        onSubmit={(input) =>
          dialog.endpoint ? data.updateEndpoint(dialog.endpoint.id, input) : data.createEndpoint(input)
        }
      />
    </div>
  );
}

function Section({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2.5">
      <div>
        <h2 className="text-[13px] font-medium">{title}</h2>
        <p className="text-[12px] text-muted-foreground">{description}</p>
      </div>
      {children}
    </section>
  );
}
