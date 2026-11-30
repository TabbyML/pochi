// @vitest-environment jsdom
import type { DisplayModel } from "@getpochi/common/vscode-webui-bridge";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useLiveChatKitGetters } from "../use-live-chat-kit-getters";

const modelListState = vi.hoisted(() => ({
  modelList: undefined as DisplayModel[] | undefined,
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
  useMcp: () => ({ toolset: {}, instructions: "", connections: {} }),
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
