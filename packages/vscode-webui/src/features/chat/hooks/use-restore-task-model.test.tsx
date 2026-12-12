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

  it("reports isRestoring for open-task until task.modelId becomes selected", () => {
    const info: PochiTaskInfo = {
      type: "open-task",
      uid: "task-5",
      cwd: "/repo",
    };
    const task = {
      id: "task-5",
      modelId: "pochi/google/gemini-2.5-flash",
    } as Task;
    const { result, rerender, props, updateSelectedModelId } = setup({
      info,
      task,
      isModelsLoading: true,
      selectedModelId: "openai/gpt-5",
    });
    expect(result.current.isRestoring).toBe(true);

    rerender({ ...props, isModelsLoading: false });
    expect(updateSelectedModelId).toHaveBeenCalledWith(
      "pochi/google/gemini-2.5-flash",
    );
    expect(result.current.isRestoring).toBe(true);

    rerender({
      ...props,
      isModelsLoading: false,
      selectedModelId: "pochi/google/gemini-2.5-flash",
    });
    expect(result.current.isRestoring).toBe(false);

    // Later manual switch does not flip isRestoring back to true.
    rerender({
      ...props,
      isModelsLoading: false,
      selectedModelId: "openai/gpt-5",
    });
    expect(result.current.isRestoring).toBe(false);
  });

  it("does not get stuck in isRestoring when open-task models refresh later, and does not hijack new-task manual switches", () => {
    const openInfo: PochiTaskInfo = {
      type: "open-task",
      uid: "task-6",
      cwd: "/repo",
    };
    const openTask = {
      id: "task-6",
      modelId: "pochi/google/gemini-2.5-flash",
    } as Task;
    const { result, rerender, props, updateSelectedModelId } = setup({
      info: openInfo,
      task: openTask,
      isModelsLoading: false,
      models: [models[1]], // task.modelId not in models yet
      selectedModelId: "openai/gpt-5",
    });
    expect(updateSelectedModelId).not.toHaveBeenCalled();
    expect(result.current.isRestoring).toBe(false);

    // Once models refresh to include task.modelId, restore still runs and settles cleanly.
    rerender({
      ...props,
      models,
      selectedModelId: "openai/gpt-5",
    });
    expect(updateSelectedModelId).toHaveBeenCalledWith(
      "pochi/google/gemini-2.5-flash",
    );
    expect(result.current.isRestoring).toBe(true);

    rerender({
      ...props,
      models,
      selectedModelId: "pochi/google/gemini-2.5-flash",
    });
    expect(result.current.isRestoring).toBe(false);

    // A new-task without info.modelId must not revert a user's manual switch when task.modelId appears.
    const newTaskHook = setup({
      info: { type: "new-task", uid: "task-7", cwd: "/repo" },
      task: undefined,
      isModelsLoading: false,
      selectedModelId: "pochi/google/gemini-2.5-flash",
    });
    newTaskHook.rerender({
      ...newTaskHook.props,
      task: { id: "task-7", modelId: "openai/gpt-5" } as Task,
      selectedModelId: "pochi/google/gemini-2.5-flash",
    });
    expect(newTaskHook.updateSelectedModelId).not.toHaveBeenCalled();
    expect(newTaskHook.result.current.isRestoring).toBe(false);
  });
});
