import NextLink from "next/link";
import { describe, expect, it } from "vitest";

import Link from "./app-link";

describe("app link", () => {
  it("disables prefetching by default and keeps the other props", () => {
    const element = Link({ href: "/5/oefening/1", className: "exercise-link", children: "Oef. 1" });

    expect(element.type).toBe(NextLink);
    expect(element.props).toMatchObject({ href: "/5/oefening/1", className: "exercise-link", prefetch: false });
  });

  it("allows prefetching when a link explicitly opts in", () => {
    expect(Link({ href: "/", prefetch: true, children: "Start" }).props.prefetch).toBe(true);
  });
});
