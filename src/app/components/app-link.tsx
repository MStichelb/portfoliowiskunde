import NextLink from "next/link";
import type { ComponentProps } from "react";

// Every route is rendered per request, so a prefetch costs a function invocation without
// delivering page content. Pages can hold dozens of links, so prefetching is opt-in.
export default function Link(props: ComponentProps<typeof NextLink>) {
  return <NextLink prefetch={false} {...props} />;
}
