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
import { PageHeader } from "@/components/common/page-header";

/** A fresh `key` per opening resets the form; closing keeps it so the dialog can animate out. */
interface DialogState {
  open: boolean;
  key: number;
  endpoint?: EndpointRow;
}

/**
 * Costs & Models: plan allowances, where the spend goes by stage and model,
 * the org's LLM endpoints and which model each pipeline role runs on.
 */
export function CostsModelsView() {
  const data = useCostsDataWithSpend();
  const [dialog, setDialog] = useState<DialogState>({ open: false, key: 0 });
  // Reset countdowns tick once a minute; nothing else here is time-based.
  const now = useNow(true, 60_000);

  const allowanceEndpoints = data.endpoints.filter((e) => e.planId !== undefined);

  return (
    <div className="space-y-8">
      <PageHeader
        title="Costs & Models"
        description="LLM endpoints, per-role models and plan allowances."
        actions={
          <Button
            type="button"
            size="sm"
            className="pressable h-7 gap-1.5 px-2.5 text-[12.5px]"
            onClick={() => setDialog((d) => ({ open: true, key: d.key + 1 }))}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Add endpoint
          </Button>
        }
      />

      {data.error ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-[12.5px]">
          {data.error}
        </p>
      ) : null}

      <div className="space-y-6">
        {allowanceEndpoints.length > 0 ? (
          allowanceEndpoints.map((endpoint) => (
            <AllowancePanel
              key={endpoint.id}
              endpoint={endpoint}
              usage={data.usage[endpoint.id]}
              usageStatus={data.usageStatus}
              now={now}
            />
          ))
        ) : data.loading ? null : (
          <div className="flex items-center gap-3 rounded-xl border border-dashed border-border px-4 py-3.5">
            <Gauge className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-[13px] font-medium">No plan connected</p>
              <p className="text-[12px] text-muted-foreground">
                Add a RouterPlus or OpenDesign Cloud plan to track usage.
              </p>
            </div>
          </div>
        )}
        <SpendBreakdown spend={data.spend} scope={data.spendScope} status={data.spendStatus} />
      </div>

      <Section title="Endpoints" description="Where Prunae sends LLM calls, and how many may run at once.">
        <EndpointsTable
          endpoints={data.endpoints}
          usage={data.usage}
          usageKnown={data.usageStatus === "ready"}
          loading={data.loading}
          emptyLabel={
            data.mode === "live" ? "No endpoints yet. Add one to start reviewing." : "No endpoints in this workspace."
          }
          onEdit={(endpoint) => setDialog((d) => ({ open: true, key: d.key + 1, endpoint }))}
          onToggle={data.setEndpointEnabled}
          onRemove={data.removeEndpoint}
          onClearExhausted={data.clearExhausted}
        />
      </Section>

      <Section
        title="Model roles"
        description={
          data.mode === "live"
            ? "Judgement roles think; mechanical work never does. Saved to your organization."
            : "Judgement roles think; mechanical work never does. Saved for this workspace in this browser."
        }
      >
        <ModelRoles
          roles={data.roles}
          endpoints={data.endpoints}
          onChange={data.setRole}
          disabled={data.rolesStatus !== "ready"}
        />
      </Section>

      <EndpointDialog
        key={dialog.key}
        open={dialog.open}
        onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
        {...(dialog.endpoint ? { endpoint: dialog.endpoint } : {})}
        endpoints={data.endpoints}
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
      <div className="space-y-0.5">
        <h2 className="text-[13px] font-medium">{title}</h2>
        <p className="text-[12px] text-muted-foreground">{description}</p>
      </div>
      {children}
    </section>
  );
}
