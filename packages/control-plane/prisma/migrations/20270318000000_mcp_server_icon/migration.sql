-- mcp-tool-permissions.md §4.1: the server's own icon, stored from its catalog fetch.
ALTER TABLE "mcp_tool_catalog" ADD COLUMN "iconSrc" TEXT;
ALTER TABLE "mcp_tool_catalog" ADD COLUMN "iconUpdatedAt" TIMESTAMPTZ(6);
