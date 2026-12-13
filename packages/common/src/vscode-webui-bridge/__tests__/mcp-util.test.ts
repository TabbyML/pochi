import type { McpServerConnection, McpStatus } from "../../mcp-utils";
import { describe, expect, it } from "vitest";
import { buildTaskScopedMcpInfo, resolveTaskMcpInfo } from "../mcp-util";

describe("buildTaskScopedMcpInfo", () => {
  it("keeps vendor tools when task-scoped MCP overrides are applied", () => {
    const connections: Record<string, McpServerConnection> = {
      pochi: {
        kind: "vendor",
        status: "ready",
        error: undefined,
        tools: {
          webFetch: {
            description: "Fetch web content",
            disabled: false,
            inputSchema: {
              jsonSchema: { type: "object" },
            },
          },
        },
      },
      context7: {
        status: "ready",
        error: undefined,
        instructions: "Use Context7 docs.",
        tools: {
          resolveLibraryId: {
            description: "Resolve library id",
            disabled: false,
            inputSchema: {
              jsonSchema: { type: "object" },
            },
          },
          getLibraryDocs: {
            description: "Fetch library docs",
            disabled: false,
            inputSchema: {
              jsonSchema: { type: "object" },
            },
          },
        },
      },
    };

    const result = buildTaskScopedMcpInfo(connections, {
      context7: {
        disabledTools: ["getLibraryDocs"],
      },
    });

    expect(result.toolset.webFetch).toEqual({
      description: "Fetch web content",
      inputSchema: {
        jsonSchema: { type: "object" },
      },
    });
    expect(result.toolset.resolveLibraryId).toEqual({
      description: "Resolve library id",
      inputSchema: {
        jsonSchema: { type: "object" },
      },
    });
    expect(result.toolset.getLibraryDocs).toBeUndefined();
    expect(result.instructions).toBe(
      "# Instructions from context7 mcp server\nUse Context7 docs.",
    );
  });
});

describe("resolveTaskMcpInfo", () => {
  const connections: Record<string, McpServerConnection> = {
    pochi: {
      kind: "vendor",
      status: "ready",
      error: undefined,
      tools: {
        webFetch: {
          description: "Fetch web content",
          disabled: false,
          inputSchema: { jsonSchema: { type: "object" } },
        },
      },
    },
    context7: {
      status: "ready",
      error: undefined,
      instructions: "Use Context7 docs.",
      tools: {
        resolveLibraryId: {
          description: "Resolve library id",
          disabled: false,
          inputSchema: { jsonSchema: { type: "object" } },
        },
        getLibraryDocs: {
          description: "Fetch library docs",
          disabled: false,
          inputSchema: { jsonSchema: { type: "object" } },
        },
      },
    },
    github: {
      status: "ready",
      error: undefined,
      instructions: "Use GitHub tools.",
      tools: {
        listIssues: {
          description: "List GitHub issues",
          disabled: false,
          inputSchema: { jsonSchema: { type: "object" } },
        },
      },
    },
  };

  const globalMcpStatus: McpStatus = {
    connections,
    toolset: {
      webFetch: {
        description: "Fetch web content",
        inputSchema: { jsonSchema: { type: "object" } },
      },
      resolveLibraryId: {
        description: "Resolve library id",
        inputSchema: { jsonSchema: { type: "object" } },
      },
      getLibraryDocs: {
        description: "Fetch library docs",
        inputSchema: { jsonSchema: { type: "object" } },
      },
      listIssues: {
        description: "List GitHub issues",
        inputSchema: { jsonSchema: { type: "object" } },
      },
    },
    instructions:
      "# Instructions from context7 mcp server\nUse Context7 docs.\n\n# Instructions from github mcp server\nUse GitHub tools.",
  };

  it.each([undefined, null, {}])(
    "falls back to global MCP info when override is %s",
    (override) => {
      expect(resolveTaskMcpInfo(globalMcpStatus, override)).toEqual({
        toolset: globalMcpStatus.toolset,
        instructions: globalMcpStatus.instructions,
      });
    },
  );

  it("scopes toolset and instructions when a non-empty override is provided", () => {
    const result = resolveTaskMcpInfo(globalMcpStatus, {
      context7: { disabledTools: ["getLibraryDocs"] },
    });

    expect(Object.keys(result.toolset)).toEqual([
      "resolveLibraryId",
      "webFetch",
    ]);
    expect(result.instructions).toBe(
      "# Instructions from context7 mcp server\nUse Context7 docs.",
    );
  });
});
