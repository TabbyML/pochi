// @vitest-environment jsdom
import type { McpStatus } from "@getpochi/common/mcp-utils";
import type {
  DisplayModel,
  McpConfigOverride,
} from "@getpochi/common/vscode-webui-bridge";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useLiveChatKitGetters } from "../use-live-chat-kit-getters";

const modelListState = vi.hoisted(() => ({
  modelList: undefined as DisplayModel[] | undefined,
}));
const mcpState = vi.hoisted<McpStatus>(() => ({
  toolset: {},
  instructions: "",
  connections: {},
}));

vi.mock("@/features/settings", () => ({
  useSelectedModels: () => ({ selectedModel: undefined }),
}));
vi.mock("@/lib/hooks/use-auto-memory-enabled", () => ({
  useAutoMemoryEnabled: () => ({ autoMemoryEnabled: false }),
}));
vi.mock("@/lib/hooks/use-custom-agents", () => ({
  useCustomAgents: () => ({ customAgents: [] }),
}));
vi.mock("@/lib/hooks/use-effective-context-window", () => ({
  useEffectiveContextWindow: () => undefined,
}));
vi.mock("@/lib/hooks/use-mcp", () => ({
  useMcp: () => mcpState,
}));
vi.mock("@/lib/hooks/use-model-list", () => ({
  useModelList: () => ({ modelList: modelListState.modelList }),
}));
vi.mock("@/lib/hooks/use-skills", () => ({
  useSkills: () => ({ skills: [] }),
}));
vi.mock("@/lib/vscode", () => ({
  vscodeHost: {},
  vscodeAutoMemoryManager: {},
}));

const model = (id: string, name: string) => ({ id, name }) as DisplayModel;

describe("useLiveChatKitGetters getModels", () => {
  it("waits for a non-empty model list, then snapshots it", () => {
    modelListState.modelList = undefined;
    const { result, rerender } = renderHook(() =>
      useLiveChatKitGetters({
        todos: { current: undefined },
        isSubTask: false,
      }),
    );
    expect(result.current.getModels()).toBeUndefined();

    modelListState.modelList = [model("openai/gpt-5", "GPT-5")];
    rerender();
    expect(result.current.getModels()).toEqual([
      { id: "openai/gpt-5", name: "GPT-5" },
    ]);

    // Later list changes must not alter the cached prompt prefix.
    modelListState.modelList = [
      model("openai/gpt-5", "GPT-5"),
      model("openai/gpt-5-mini", "GPT-5 mini"),
    ];
    rerender();
    expect(result.current.getModels()).toEqual([
      { id: "openai/gpt-5", name: "GPT-5" },
    ]);
  });
});

describe("useLiveChatKitGetters getMcpInfo", () => {
  it("applies mcpConfigOverride and falls back to global MCP info when empty", () => {
    mcpState.connections = {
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
    mcpState.toolset = {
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
    };
    mcpState.instructions =
      "# Instructions from context7 mcp server\nUse Context7 docs.\n\n# Instructions from github mcp server\nUse GitHub tools.";

    const { result, rerender } = renderHook(
      ({ mcpConfigOverride }: { mcpConfigOverride?: McpConfigOverride }) =>
        useLiveChatKitGetters({
          todos: { current: undefined },
          isSubTask: true,
          mcpConfigOverride,
        }),
      {
        initialProps: {
          mcpConfigOverride: {
            context7: { disabledTools: ["getLibraryDocs"] },
          } as McpConfigOverride,
        },
      },
    );

    expect(Object.keys(result.current.getMcpInfo().toolset)).toEqual([
      "resolveLibraryId",
    ]);
    expect(result.current.getMcpInfo().instructions).toBe(
      "# Instructions from context7 mcp server\nUse Context7 docs.",
    );

    rerender({ mcpConfigOverride: {} });
    expect(result.current.getMcpInfo()).toEqual({
      toolset: mcpState.toolset,
      instructions: mcpState.instructions,
    });
  });
});
