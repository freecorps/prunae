import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { ProfileEditor } from "../src/components/profile/profile-editor.tsx";
import { SearchableSelect } from "../src/components/common/searchable-select.tsx";
import { matchesSearch, useListSearch } from "../src/lib/list-search.ts";
import { PREVIEW_SESSION } from "../src/lib/session.ts";
import { renderApp, useCleanPage } from "./helpers.tsx";

const MODELS = ["claude-haiku-5.5", "claude-sonnet-5.5", "deepseek-v4.1-flash", "gemini-4-argon"];
const optionNames = () => screen.queryAllByRole("option").map((o) => o.textContent);
const search = (name: string, value: string) =>
  fireEvent.change(screen.getByPlaceholderText(name), { target: { value } });

describe("searchable select", () => {
  useCleanPage();

  function setup(extra: { action?: { content: string; onSelect: () => void } } = {}) {
    const onValueChange = vi.fn();
    render(
      <SearchableSelect
        value="deepseek-v4.1-flash"
        onValueChange={onValueChange}
        options={[
          ...MODELS.map((id) => ({ value: id, label: id })),
          { value: "off", label: "claude-retired", disabled: true },
        ]}
        searchLabel="Search models…"
        emptyText="No models match."
        aria-label="Model"
        {...extra}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Model" });
    return { onValueChange, trigger };
  }

  it("filters by words in any order, keeping the list order, and picks with the keyboard", async () => {
    const { onValueChange, trigger } = setup();
    expect(trigger.textContent).toBe("deepseek-v4.1-flash");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await screen.findByPlaceholderText("Search models…");
    expect(optionNames()).toEqual([...MODELS, "claude-retired"]);
    expect(screen.getByRole("option", { name: "deepseek-v4.1-flash" }).getAttribute("aria-checked")).toBe("true");

    search("Search models…", "claude");
    await waitFor(() => expect(optionNames()).toEqual(["claude-haiku-5.5", "claude-sonnet-5.5", "claude-retired"]));
    search("Search models…", "5.5 SONNET");
    await waitFor(() => expect(optionNames()).toEqual(["claude-sonnet-5.5"]));
    fireEvent.keyDown(screen.getByPlaceholderText("Search models…"), { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("claude-sonnet-5.5");
    await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
  });

  it("says when nothing matches and still offers the action", async () => {
    const onSelect = vi.fn();
    const { onValueChange, trigger } = setup({ action: { content: "Custom…", onSelect } });
    fireEvent.click(trigger);
    await screen.findByPlaceholderText("Search models…");
    search("Search models…", "llama");
    expect(await screen.findByText("No models match.")).toBeTruthy();
    expect(optionNames()).toEqual(["Custom…"]);
    fireEvent.click(screen.getByRole("option", { name: "Custom…" }));
    expect(onSelect).toHaveBeenCalledOnce();
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("does not report picking the current value again", async () => {
    const { onValueChange, trigger } = setup();
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: "deepseek-v4.1-flash" }));
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("switches a model role to a typed custom model id, with the field focused", async () => {
    window.history.replaceState(null, "", "/#/costs");
    renderApp({ initialSession: PREVIEW_SESSION });
    fireEvent.click(await screen.findByRole("combobox", { name: "Review model" }, { timeout: 5_000 }));
    fireEvent.click(await screen.findByRole("option", { name: "Custom model ID…" }));
    const input = await screen.findByRole("textbox", { name: "Review model" });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "acme/model-1" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect((await screen.findByRole("combobox", { name: "Review model" })).textContent).toBe("acme/model-1");
  });
});

describe("list search", () => {
  useCleanPage();

  it("matches every word, ignoring case", () => {
    expect(matchesSearch("freecorps/Prunae#12 Fix login", "login prunae")).toBe(true);
    expect(matchesSearch("freecorps/prunae", "prunae ember")).toBe(false);
    expect(matchesSearch("anything", " ")).toBe(true);
  });

  it("is offered from six items and stops filtering when the list gets short", () => {
    const { result, rerender } = renderHook(({ items }) => useListSearch(items, (i) => i), {
      initialProps: { items: ["a1", "a2", "b1", "b2", "c1", "c2"] },
    });
    expect(result.current.searchable).toBe(true);
    act(() => result.current.setQuery("a"));
    expect(result.current.visible).toEqual(["a1", "a2"]);
    rerender({ items: ["a1", "b1"] });
    expect(result.current.searchable).toBe(false);
    expect(result.current.visible).toEqual(["a1", "b1"]);
  });
});

describe("concern passes picker", () => {
  useCleanPage();

  it("picks from the list and falls back to auto when the last pick is cleared", async () => {
    const onChange = vi.fn();
    const editor = (value: "auto" | ("logic" | "ui")[]) => (
      <ProfileEditor scope="org" layer={{ "generation.concern_passes": value }} onChange={onChange} />
    );
    const { rerender } = render(editor(["ui"]));
    const open = (name: string) => fireEvent.keyDown(screen.getByRole("button", { name }), { key: "Enter" });
    open("Concern passes: ui");
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "logic" }));
    expect(onChange).toHaveBeenLastCalledWith({ "generation.concern_passes": ["logic", "ui"] });
    // The menu stays open to pick several.
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "ui" }));
    expect(onChange).toHaveBeenLastCalledWith({ "generation.concern_passes": "auto" });
    rerender(editor("auto"));
    expect(screen.getByRole("menuitemcheckbox", { name: "auto" }).getAttribute("aria-checked")).toBe("true");
  });
});
