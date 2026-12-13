/**
 * Version of the machine-readable contract shared by the SDK, CLI, MCP server
 * and HTTP routes. Bump it when a response field changes meaning or disappears.
 */
export const AGENTSCAD_SCHEMA_VERSION = "1.0" as const;

export type AgentScadSchemaVersion = typeof AGENTSCAD_SCHEMA_VERSION;
