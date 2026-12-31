import type { AppContext, AuthContext } from "./api-context";
import { callMcpTool } from "./mcp-tool-service";
import { clampNumber } from "./entity-utils";
import { createMemoRecord, deleteMemosRecord, getCurrentWorkspaceIdentity, getMemoDetail, getMemoDetailRow, getSharedMemoWriteState, getTableMemoSource,
  getMemosForBulkAction, importMemosRecord, listMemosForMcp, mergeMemosRecord, moveMemosToNotebook,
  readPageRow, restoreMemosRecord, searchMemoSummaries, updateMemoRecord } from "./memo-service";

// Both remote MCP and the built-in companion use this exact dispatcher.
export const executeWorkspaceTool = (
  context: AppContext,
  auth: AuthContext,
  name: string,
  args: Record<string, unknown>,
  options?: { includeAudio?: boolean },
) => {
  const tool: AuthContext = { ...auth, viaTool: true };
  context.set?.("auth", tool);
  // Whatever kind of context this is, the tool sees that an agent calls it.
  const seen = context.get("auth")?.viaTool ? context
    : Object.create(context, { get: { value: (key: string) => key === "auth" ? tool : context.get(key as "auth") } }) as AppContext;
  return callMcpTool(seen, tool, name, args, { clampNumber, createMemoRecord, deleteMemosRecord,
    getCurrentWorkspaceIdentity, getMemoDetail, getMemoDetailRow, getSharedMemoWriteState, getTableMemoSource, getMemosForBulkAction, importMemosRecord,
    listMemosForMcp, mergeMemosRecord, moveMemosToNotebook, readPageRow, restoreMemosRecord, searchMemoSummaries, updateMemoRecord }, options);
};
