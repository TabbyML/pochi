// @vitest-environment jsdom
import type {
  DisplayModel,
  PochiTaskInfo,
} from "@getpochi/common/vscode-webui-bridge";
import type { Task } from "@getpochi/livekit";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useRestoreTaskModel } from "./use-restore-task-model";

const models: DisplayModel[] = [
  {
    id: "pochi/google/gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
    type: "vendor",
    vendorId: "pochi",
    modelId: "google/gemini-2.5-flash",
    options: {},
    getCredentials: vi.fn(),
  },
  {
    id: "openai/gpt-5",
    name: "GPT-5",
    type: "provider",
    modelId: "gpt-5",
    baseURL: "https://api.openai.com/v1",
    apiKey: "test",
    contextWindow: 128000,
    maxTokens: 16384,
  } as unknown as DisplayModel,
];

type Props = Parameters<typeof useRestoreTaskModel>[0];

function setup(overrides: Partial<Props>) {
  const updateSelectedModelId = vi.fn();
  const props: Props = {
    task: undefined,
    info: { type: "new-task", uid: "task-1", cwd: "/repo" },
    isModelsLoading: false,
    models,
    selectedModelId: "openai/gpt-5",
    updateSelectedModelId,
    ...overrides,
  };
  const hook = renderHook((p: Props) => useRestoreTaskModel(p), {
    initialProps: props,
  });
  return { ...hook, props, updateSelectedModelId };
}

describe("useRestoreTaskModel", () => {
  it("resolves modelId for new-task using resolveModelFromId formats", () => {
    const { updateSelectedModelId } = setup({
      info: {
        type: "new-task",
        uid: "task-1",
        cwd: "/repo",
        modelId: "google/gemini-2.5-flash",
      },
    });

    expect(updateSelectedModelId).toHaveBeenCalledWith(
      "pochi/google/gemini-2.5-flash",
    );
  });

  it("ignores unavailable modelId on new-task and falls back gracefully", () => {
    const { result, updateSelectedModelId } = setup({
      info: {
        type: "new-task",
        uid: "task-2",
        cwd: "/repo",
        modelId: "nonexistent/model",
      },
    });

    expect(updateSelectedModelId).not.toHaveBeenCalled();
    expect(result.current.isRestoring).toBe(false);
  });

  it("restores task.modelId when info has no modelId", () => {
    const { result, updateSelectedModelId } = setup({
      info: { type: "open-task", uid: "task-3", cwd: "/repo" },
      task: { id: "task-3", modelId: "openai/gpt-5" } as Task,
    });

    expect(updateSelectedModelId).toHaveBeenCalledWith("openai/gpt-5");
    expect(result.current.isRestoring).toBe(false);
  });

  it("reports isRestoring until the requested model is selected", () => {
    const info: PochiTaskInfo = {
      type: "new-task",
      uid: "task-4",
      cwd: "/repo",
      modelId: "pochi/google/gemini-2.5-flash",
    };
    const { result, rerender, props } = setup({
      info,
      isModelsLoading: true,
    });
    expect(result.current.isRestoring).toBe(true);

    rerender({ ...props, isModelsLoading: false });
    expect(result.current.isRestoring).toBe(true);

    rerender({
      ...props,
      isModelsLoading: false,
      selectedModelId: "pochi/google/gemini-2.5-flash",
    });
    expect(result.current.isRestoring).toBe(false);

    // A later manual model change must not block the task again.
    rerender({ ...props, isModelsLoading: false });
    expect(result.current.isRestoring).toBe(false);
  });
});
