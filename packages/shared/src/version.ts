/** Version of the Orcagram distribution (CLI, daemon, MCP server). */
export const ORCAGRAM_VERSION = '0.1.3'

/**
 * Version of the local HTTP API spoken over the Unix socket / localhost port.
 * Bump on breaking changes; additive changes keep the number.
 */
export const LOCAL_API_VERSION = 1

/** Oldest local API version a client of this build can talk to. */
export const MIN_COMPATIBLE_API_VERSION = 1

export function isApiCompatible(serverApiVersion: number): boolean {
  return serverApiVersion >= MIN_COMPATIBLE_API_VERSION && serverApiVersion <= LOCAL_API_VERSION
}
