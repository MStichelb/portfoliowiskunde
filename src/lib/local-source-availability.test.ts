import { describe, expect, it } from "vitest";

import { localSourcesAvailable } from "./local-source-availability";

describe("localSourcesAvailable", () => {
  it("hides local test sources only in production", () => {
    expect(localSourcesAvailable("production")).toBe(false);
    expect(localSourcesAvailable("development")).toBe(true);
    expect(localSourcesAvailable("test")).toBe(true);
  });
});
