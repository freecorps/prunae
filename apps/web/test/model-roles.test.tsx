import { act, render } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { ModelRoles } from "../src/components/costs/model-roles";
import type { EndpointRow, RoleAssignment } from "../src/lib/use-costs-data";

const { client, session } = vi.hoisted(() => ({
  client: { action: vi.fn() },
  session: { activeOrg: { id: "a", shard: "org:a" } },
}));
vi.mock("@/lib/session", () => ({
  useSession: () => ({ session: { mode: "live" }, client, activeOrg: session.activeOrg }),
}));

const endpoint: EndpointRow = {
  id: "ep",
  name: "Test",
  provider: "openai",
  providerLabel: "OpenAI",
  baseUrl: "",
  secretRefHint: "",
  hasSecretRef: true,
  maxConcurrency: 3,
  headroomSlots: 1,
  costScale: 1,
  enabled: true,
  updatedAt: 0,
  lanes: { chat: 1, review: 1, background: 1 },
};
const role: RoleAssignment = { role: "review", endpointId: endpoint.id, model: "current", reasoning: "auto" };

function pendingCatalog() {
  let resolve!: (catalog: { models: string[]; source: "remote" }) => void;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function table() {
  return <ModelRoles roles={[role]} endpoints={[endpoint]} onChange={async () => ({ ok: true })} />;
}

it("keeps the pending catalog across role rerenders", async () => {
  const pending = pendingCatalog();
  client.action.mockReset().mockReturnValueOnce(pending.promise);
  const view = render(table());
  view.rerender(table());
  await act(async () => pending.resolve({ models: ["remote"], source: "remote" }));
  expect(client.action).toHaveBeenCalledTimes(1);
  expect(view.container.querySelector('[title="Refresh models from Test (1 loaded)"]')).toBeTruthy();
  view.unmount();
});

it("ignores a late catalog from another org with the same endpoint id", async () => {
  const pending = pendingCatalog();
  client.action
    .mockReset()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ models: ["a", "b"], source: "remote" });
  session.activeOrg = { id: "a", shard: "org:a" };
  const view = render(table());
  session.activeOrg = { id: "b", shard: "org:b" };
  view.rerender(table());
  await act(async () => pending.resolve({ models: ["old"], source: "remote" }));
  expect(view.container.querySelector('[title="Refresh models from Test (2 loaded)"]')).toBeTruthy();
  view.unmount();
});
