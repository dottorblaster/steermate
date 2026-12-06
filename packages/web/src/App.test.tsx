import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { App } from "./App";

describe("App", () => {
  it("renders the product name and tagline", () => {
    render(<App />);

    expect(screen.getByRole("heading", { name: "Steermate" })).toBeTruthy();
    expect(screen.getByText("Your Pi sessions. Any screen. Same agent.")).toBeTruthy();
  });
});
