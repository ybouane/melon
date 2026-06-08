/**
 * MCP host (PLAN.md §2.1, §7). Melon places the tool's own MCP config in the Space
 * (mcp.json) so integrated agents pick it up natively, and can host user MCP servers.
 */

export interface McpServerInfo {
  name: string;
  /** "stdio" (spawned command) or "http" (URL). */
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  /** Whether the Core currently has it connected. */
  connected: boolean;
  /** Tool names exposed by the server (populated once connected). */
  tools?: string[];
  /** Connection error, if the last connect attempt failed. */
  error?: string;
}
