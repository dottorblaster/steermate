import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("App", () => {
  it("shows the pairing experience when unauthenticated", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ authenticated: false }), { status: 200 })),
    );

    render(<App />);

    expect(await screen.findByRole("heading", { name: "Pair this browser" })).toBeTruthy();
    expect(screen.getByText("Steermate")).toBeTruthy();
    expect(screen.getByLabelText("Pairing code")).toBeTruthy();
  });
});
