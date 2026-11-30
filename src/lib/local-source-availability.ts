/**
 * Local filesystem sources only work on a development machine; production
 * refuses them (see storage/index.ts). Offer the choice only outside production.
 */
export function localSourcesAvailable(nodeEnv: string | undefined = process.env.NODE_ENV): boolean {
  return nodeEnv !== "production";
}
