import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import { App } from "../src/App.tsx";

describe("App", () => {
  it("renders the Prunae workspace shell", () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "Prunae" })).toBeTruthy();
  });
});
