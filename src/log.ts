/** Diagnostics go to stderr only: stdout carries the MCP protocol (stdio transport). */

export function log(message: string): void {
  process.stderr.write(`[x-literature-mcp] ${message}\n`);
}
