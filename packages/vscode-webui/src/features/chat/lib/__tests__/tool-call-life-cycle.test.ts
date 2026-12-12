// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  BackgroundJobManager,
  type Message,
  type Task,
} from "@getpochi/livekit";
import { encodeStoreId } from "@getpochi/common/store-id-utils";
import { browserSessionManager } from "@/lib/browser-session-manager";
import { makeJobStore } from "@getpochi/livekit/testing";
import type { Todo } from "@getpochi/tools";
import { blobStore } from "@/lib/remote-blob-store";
import { ManagedToolCallLifeCycle } from "../tool-call-life-cycle";

const vscodeHostMock = vi.hoisted(() => ({}) as Record<string, unknown>);

vi.mock("@/lib/vscode", () => ({
  vscodeHost: vscodeHostMock,
}));

const availableModelIds = vi.hoisted(() => ["pochi/fast-model"]);

vi.mock("@/lib/available-models", () => ({
  resolveRequestedModel: vi.fn(async (model: string) => {
    const id = availableModelIds.find(
      (id) => id === model || id.endsWith(`/${model}`),
    );
    if (!id) throw new Error(`Model "${model}" is not available.`);
    return { id };
  }),
}));

function makeStore() {
  return {
    storeId: "store-1",
    subscribe: vi.fn(() => vi.fn()),
  };
}

function makeCompletingStore(message: Message) {
  const subscribers: ((task: { status: string }) => void)[] = [];
  const store = {
    storeId: "store-1",
    query: vi.fn(() => [{ data: message }]),
    subscribe: vi.fn((_query, listener) => {
      subscribers.push(listener);
      return vi.fn();
    }),
  };

  return {
    store,
    completeSubtask: () => subscribers.at(-1)?.({ status: "completed" }),
  };
}

async function makeStreamingNewTaskLifecycle(
  outerAbortSignal = new AbortController().signal,
) {
  const lifecycle = new ManagedToolCallLifeCycle(
    makeStore() as never,
    { toolName: "newTask", toolCallId: "tool-call-1" },
    outerAbortSignal,
  );

  lifecycle.execute({ background: false, _meta: { uid: "subtask-1" } });
  await vi.waitFor(() => expect(lifecycle.status).toBe("execute:streaming"));

  return lifecycle;
}

describe("ManagedToolCallLifeCycle top-level task spawn", () => {
  function makeParentStore() {
    return {
      storeId: "store-1",
      query: vi.fn(() => ({ id: "parent", cwd: "/repo" })),
      subscribe: vi.fn(() => vi.fn()),
    };
  }

  it("opens the task in a background tab and completes immediately", async () => {
    vscodeHostMock.openTaskInPanel = vi.fn(async () => undefined);
    vscodeHostMock.createWorktree = vi.fn();
    const store = makeParentStore();
    const lifecycle = new ManagedToolCallLifeCycle(
      store as never,
      { toolName: "newTask", toolCallId: "spawn-1" },
      new AbortController().signal,
    );

    lifecycle.execute(
      {
        description: "Fix it",
        prompt: "Fix the bug",
        spawn: "task",
        _meta: { uid: "task-1" },
      },
      { taskId: "parent" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.createWorktree).not.toHaveBeenCalled();
    expect(vscodeHostMock.openTaskInPanel).toHaveBeenCalledWith(
      {
        type: "new-task",
        uid: "task-1",
        cwd: "/repo",
        prompt: "Fix the bug",
        spawnedByTaskId: "parent",
      },
      { preview: false, background: true },
    );
    expect(store.subscribe).not.toHaveBeenCalled();
    expect(lifecycle.complete.reason).toBe("execute-finish");
    const { result, taskId } = lifecycle.complete.result as {
      result: string;
      taskId: string;
    };
    expect(taskId).toBe("task-1");
    expect(result).toContain("Started top-level task task-1");
    expect(result).toContain("pochi://$/transcripts/task-1.md");
    expect(result).toContain("sendMessage");
  });

  it("passes the canonical modelId when spawning a top-level task with model", async () => {
    vscodeHostMock.openTaskInPanel = vi.fn(async () => undefined);
    const store = makeParentStore();
    const lifecycle = new ManagedToolCallLifeCycle(
      store as never,
      { toolName: "newTask", toolCallId: "spawn-model" },
      new AbortController().signal,
    );

    lifecycle.execute(
      {
        description: "Fix it",
        prompt: "Fix the bug",
        spawn: "task",
        model: "fast-model",
        _meta: { uid: "task-2" },
      },
      { taskId: "parent" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.openTaskInPanel).toHaveBeenCalledWith(
      {
        type: "new-task",
        uid: "task-2",
        cwd: "/repo",
        prompt: "Fix the bug",
        modelId: "pochi/fast-model",
        spawnedByTaskId: "parent",
      },
      { preview: false, background: true },
    );
  });

  it("rejects an unavailable model instead of silently falling back", async () => {
    vscodeHostMock.openTaskInPanel = vi.fn(async () => undefined);
    const store = makeParentStore();
    const lifecycle = new ManagedToolCallLifeCycle(
      store as never,
      { toolName: "newTask", toolCallId: "spawn-bad-model" },
      new AbortController().signal,
    );

    lifecycle.execute(
      {
        description: "Fix it",
        prompt: "Fix the bug",
        spawn: "task",
        model: "missing/model",
        _meta: { uid: "task-3" },
      },
      { taskId: "parent" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.openTaskInPanel).not.toHaveBeenCalled();
    expect(lifecycle.complete.result).toEqual({
      error: 'Failed to execute tool: Model "missing/model" is not available.',
    });
  });

  it("starts the task in a new worktree from the parent's HEAD", async () => {
    vscodeHostMock.openTaskInPanel = vi.fn(async () => undefined);
    vscodeHostMock.createWorktree = vi.fn(async () => ({
      path: "/repo.worktree/fix-it",
      branch: "fix-it",
    }));
    const lifecycle = new ManagedToolCallLifeCycle(
      makeParentStore() as never,
      { toolName: "newTask", toolCallId: "spawn-2" },
      new AbortController().signal,
    );

    lifecycle.execute(
      {
        description: "Fix it",
        prompt: "Fix the bug",
        spawn: "task",
        isolation: "worktree",
        _meta: { uid: "task-2" },
      },
      { taskId: "parent" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.createWorktree).toHaveBeenCalledWith({
      baseCwd: "/repo",
      generateBranchName: { prompt: "Fix it" },
    });
    expect(vscodeHostMock.openTaskInPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: "/repo.worktree/fix-it",
        spawnedByTaskId: "parent",
      }),
      { preview: false, background: true },
    );
    const { result } = lifecycle.complete.result as { result: string };
    expect(result).toContain("/repo.worktree/fix-it (branch fix-it)");
  });

  it("fails without opening a tab when the worktree cannot be created", async () => {
    vscodeHostMock.openTaskInPanel = vi.fn(async () => undefined);
    vscodeHostMock.createWorktree = vi.fn(async () => null);
    const lifecycle = new ManagedToolCallLifeCycle(
      makeParentStore() as never,
      { toolName: "newTask", toolCallId: "spawn-3" },
      new AbortController().signal,
    );

    lifecycle.execute(
      {
        description: "Fix it",
        prompt: "Fix the bug",
        spawn: "task",
        isolation: "worktree",
        _meta: { uid: "task-3" },
      },
      { taskId: "parent" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.openTaskInPanel).not.toHaveBeenCalled();
    expect(lifecycle.complete.result).toEqual({
      error: "Failed to execute tool: Failed to create a worktree for the task.",
    });
  });

  it("reports an error and removes the worktree when the tab fails to open", async () => {
    vscodeHostMock.openTaskInPanel = vi.fn(async () => {
      throw new Error("Failed to open the task tab.");
    });
    vscodeHostMock.createWorktree = vi.fn(async () => ({
      path: "/repo.worktree/fix-it",
      branch: "fix-it",
    }));
    vscodeHostMock.deleteWorktree = vi.fn(async () => true);
    const lifecycle = new ManagedToolCallLifeCycle(
      makeParentStore() as never,
      { toolName: "newTask", toolCallId: "spawn-4" },
      new AbortController().signal,
    );

    lifecycle.execute(
      {
        description: "Fix it",
        prompt: "Fix the bug",
        spawn: "task",
        isolation: "worktree",
        _meta: { uid: "task-4" },
      },
      { taskId: "parent" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.deleteWorktree).toHaveBeenCalledWith(
      "/repo.worktree/fix-it",
      { deleteBranch: true },
    );
    expect(lifecycle.complete.result).toEqual({
      error: "Failed to execute tool: Failed to open the task tab.",
    });
  });

  it("removes the worktree when aborted before the tab opens", async () => {
    const abortController = new AbortController();
    vscodeHostMock.openTaskInPanel = vi.fn(async () => undefined);
    vscodeHostMock.createWorktree = vi.fn(async () => {
      abortController.abort();
      return { path: "/repo.worktree/fix-it", branch: "fix-it" };
    });
    vscodeHostMock.deleteWorktree = vi.fn(async () => true);
    const lifecycle = new ManagedToolCallLifeCycle(
      makeParentStore() as never,
      { toolName: "newTask", toolCallId: "spawn-5" },
      abortController.signal,
    );

    lifecycle.execute(
      {
        description: "Fix it",
        prompt: "Fix the bug",
        spawn: "task",
        isolation: "worktree",
        _meta: { uid: "task-5" },
      },
      { taskId: "parent" },
    );

    await vi.waitFor(() =>
      expect(vscodeHostMock.deleteWorktree).toHaveBeenCalledWith(
        "/repo.worktree/fix-it",
        { deleteBranch: true },
      ),
    );
    expect(vscodeHostMock.openTaskInPanel).not.toHaveBeenCalled();
  });
});

describe("ManagedToolCallLifeCycle", () => {
  it("starts recording before running a command in a manually opened browser subtask", async () => {
    const store = { ...makeStore(), storeId: encodeStoreId(null, "parent") };
    const lifecycle = new ManagedToolCallLifeCycle(
      store as never,
      { toolName: "executeCommand", toolCallId: "open" },
      new AbortController().signal,
    );
    vscodeHostMock.readBrowserAgentSettings = vi.fn(async () => ({
      browserSettings: { initial: { runtime: { mode: "localChrome" } } },
    }));
    const register = vi.fn(async () => ({}));
    vscodeHostMock.registerBrowserSession = register;
    vscodeHostMock.unregisterBrowserSession = vi.fn(async () => {});
    const execute = vi.fn(async () => ({ output: "ok" }));
    vscodeHostMock.executeToolCall = execute;
    try {
      lifecycle.execute({ command: "agent-browser open example.org" }, {
        taskId: "browser",
        builtinSubAgentInfo: { type: "browser", sessionId: "browser" },
      });
      await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
      expect(register).toHaveBeenCalledExactlyOnceWith("browser", "parent");
      expect(execute).toHaveBeenCalledOnce();
      expect(register).toHaveBeenCalledBefore(execute);
    } finally {
      await browserSessionManager.unregisterSession("browser", "launch", store as never);
    }
  });

  it("runs an isolated foreground newTask in a worktree and reports kept changes", async () => {
    const worktree = { path: "/repo.worktree/subagent-1", branch: "subagent/1" };
    vscodeHostMock.createSubagentWorktree = vi.fn(async () => worktree);
    vscodeHostMock.finalizeSubagentWorktree = vi.fn(async () => ({
      ...worktree,
      removed: false,
    }));
    const { store, completeSubtask } = makeCompletingStore({
      id: "assistant-1",
      role: "assistant",
      parts: [
        { type: "step-start" },
        {
          type: "tool-attemptCompletion",
          toolCallId: "attempt-tool-1",
          state: "output-available",
          input: { result: "Fixed." },
        },
      ],
    } as Message);
    const lifecycle = new ManagedToolCallLifeCycle(
      store as never,
      { toolName: "newTask", toolCallId: "tool-call-1" },
      new AbortController().signal,
    );

    lifecycle.execute(
      {
        background: false,
        isolation: "worktree",
        _meta: { uid: "subtask-1" },
      },
      { taskId: "parent" },
    );
    await vi.waitFor(() => expect(lifecycle.status).toBe("execute:streaming"));
    expect(vscodeHostMock.createSubagentWorktree).toHaveBeenCalledWith(
      "subtask-1",
      "parent",
    );



    completeSubtask();

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.finalizeSubagentWorktree).toHaveBeenCalledWith(
      "subtask-1",
    );
    const { result } = lifecycle.complete.result as { result: string };
    expect(result).toMatch(/^Fixed\./);
    expect(result).toContain(
      `isolated worktree at ${worktree.path} (branch ${worktree.branch})`,
    );
  });

  it.each([
    { background: false, source: "lifecycle" },
    { background: false, source: "parent" },
    { background: true, source: "lifecycle" },
    { background: true, source: "parent" },
  ])(
    "cleans up cancellation during worktree creation ($source, background: $background)",
    async ({ background, source }) => {
      const worktree = {
        path: "/repo.worktree/subagent-1",
        branch: "subagent/1",
      };
      let finishCreate!: (value: typeof worktree) => void;
      vscodeHostMock.createSubagentWorktree = vi.fn(
        () =>
          new Promise<typeof worktree>((resolve) => {
            finishCreate = resolve;
          }),
      );
      const finalize = vi.fn(async () => ({ ...worktree, removed: true }));
      vscodeHostMock.finalizeSubagentWorktree = finalize;
      const outer = new AbortController();
      const lifecycle = new ManagedToolCallLifeCycle(
        makeStore() as never,
        { toolName: "newTask", toolCallId: "cancel-create" },
        outer.signal,
      );

      lifecycle.execute({
        background,
        isolation: "worktree",
        _meta: { uid: "subtask-1" },
      });
      if (source === "lifecycle") lifecycle.abort("user-abort");
      else outer.abort("user-abort");
      expect(finalize).not.toHaveBeenCalled();
      finishCreate(worktree);

      await vi.waitFor(() => {
        expect(finalize).toHaveBeenCalledExactlyOnceWith("subtask-1");
        expect(lifecycle.status).toBe("complete");
      });
      expect(lifecycle.complete.reason).toBe("user-abort");
    },
  );

  it.each(["lifecycle", "parent"])(
    "cleans up cancellation after foreground preparation (%s)",
    async (source) => {
      const worktree = {
        path: "/repo.worktree/subagent-1",
        branch: "subagent/1",
      };
      let finishCreate!: (value: typeof worktree) => void;
      const creation = new Promise<typeof worktree>((resolve) => {
        finishCreate = resolve;
      });
      vscodeHostMock.createSubagentWorktree = vi.fn(() => creation);
      const finalize = vi.fn(async () => ({ ...worktree, removed: true }));
      vscodeHostMock.finalizeSubagentWorktree = finalize;
      const outer = new AbortController();
      const lifecycle = new ManagedToolCallLifeCycle(
        makeStore() as never,
        { toolName: "newTask", toolCallId: "cancel-prepared" },
        outer.signal,
      );
      lifecycle.execute({
        background: false,
        isolation: "worktree",
        _meta: { uid: "subtask-1" },
      });
      finishCreate(worktree);
      // Let runNewTask return before cancelling, but don't start streaming yet.
      await creation;
      if (source === "lifecycle") lifecycle.abort("user-abort");
      else outer.abort("user-abort");

      await vi.waitFor(() => {
        expect(finalize).toHaveBeenCalledExactlyOnceWith("subtask-1");
        expect(lifecycle.status).toBe("complete");
      });
      expect(lifecycle.complete.reason).toBe("user-abort");
    },
  );

  it("persists the canonical model for background subagents", async () => {
    const { store } = makeJobStore();
    const manager = BackgroundJobManager.forStore(store);
    const handoff = vi
      .spyOn(manager, "backgroundSubTask")
      .mockResolvedValueOnce(undefined);
    const lifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "newTask", toolCallId: "background-model" },
      new AbortController().signal,
    );
    try {
      lifecycle.execute(
        {
          background: true,
          model: "fast-model",
          description: "Explore",
          _meta: { uid: "subtask-1" },
        },
        { taskId: "parent" },
      );
      await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
      expect(handoff).toHaveBeenCalledWith(
        expect.objectContaining({ model: "pochi/fast-model" }),
        expect.anything(),
      );
    } finally {
      handoff.mockRestore();
      await manager.dispose();
    }
  });

  it("cleans up the worktree when background handoff fails", async () => {
    const worktree = { path: "/repo.worktree/subagent-1", branch: "subagent/1" };
    vscodeHostMock.createSubagentWorktree = vi.fn(async () => worktree);
    const finalize = vi.fn(async () => ({ ...worktree, removed: true }));
    vscodeHostMock.finalizeSubagentWorktree = finalize;
    const { store } = makeJobStore();
    const manager = BackgroundJobManager.forStore(store);
    const handoff = vi
      .spyOn(manager, "backgroundSubTask")
      .mockRejectedValueOnce(new Error("handoff failed"));
    const lifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "newTask", toolCallId: "failed-handoff" },
      new AbortController().signal,
    );
    try {
      lifecycle.execute({ isolation: "worktree", _meta: { uid: "subtask-1" } });
      await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
      expect(finalize).toHaveBeenCalledExactlyOnceWith("subtask-1");
      expect(lifecycle.complete.result).toEqual({
        error: "Failed to execute tool: handoff failed",
      });
    } finally {
      handoff.mockRestore();
      await manager.dispose();
    }
  });

  it("leaves a successfully handed-off worktree to the background executor", async () => {
    const worktree = { path: "/repo.worktree/subagent-1", branch: "subagent/1" };
    vscodeHostMock.createSubagentWorktree = vi.fn(async () => worktree);
    const finalize = vi.fn();
    vscodeHostMock.finalizeSubagentWorktree = finalize;
    const { store } = makeJobStore();
    const manager = BackgroundJobManager.forStore(store);
    let finishHandoff!: () => void;
    const handedOff = new Promise<void>((resolve) => {
      finishHandoff = resolve;
    });
    const handoff = vi
      .spyOn(manager, "backgroundSubTask")
      .mockReturnValueOnce(handedOff);
    const lifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "newTask", toolCallId: "successful-handoff" },
      new AbortController().signal,
    );
    try {
      lifecycle.execute({ isolation: "worktree", _meta: { uid: "subtask-1" } });
      await vi.waitFor(() => expect(handoff).toHaveBeenCalledOnce());
      finishHandoff();
      await handedOff;
      lifecycle.abort("user-abort");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(lifecycle.complete.reason).toBe("user-abort");
      expect(finalize).not.toHaveBeenCalled();
    } finally {
      handoff.mockRestore();
      await manager.dispose();
    }
  });

  it("reports worktree creation failures without trying to finalize a missing worktree", async () => {
    vscodeHostMock.createSubagentWorktree = vi
      .fn()
      .mockRejectedValue(new Error("checkout failed"));
    const finalize = vi.fn();
    vscodeHostMock.finalizeSubagentWorktree = finalize;
    const lifecycle = new ManagedToolCallLifeCycle(
      makeStore() as never,
      { toolName: "newTask", toolCallId: "failed-create" },
      new AbortController().signal,
    );

    lifecycle.execute({ isolation: "worktree", _meta: { uid: "subtask-1" } });
    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(finalize).not.toHaveBeenCalled();
    expect(lifecycle.complete.result).toEqual({
      error: "Failed to execute tool: checkout failed",
    });
  });

  it("completes with an error when uploading media output fails", async () => {
    const put = vi.spyOn(blobStore, "put").mockRejectedValueOnce(
      new Error("Upload failed (HTTP 429): Too many requests"),
    );
    vscodeHostMock.executeToolCall = vi.fn(async () => ({
      type: "media",
      mimeType: "image/png",
      data: btoa("png"),
    }));
    const lifecycle = new ManagedToolCallLifeCycle(
      makeStore() as never,
      { toolName: "readFile", toolCallId: "read-image" },
      new AbortController().signal,
    );
    try {
      lifecycle.execute({ path: "image.png" });

      await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
      expect(lifecycle.complete.result).toEqual({
        error:
          "Failed to execute tool: Upload failed (HTTP 429): Too many requests",
      });
    } finally {
      put.mockRestore();
    }
  });

  it("resolves attemptTodoCompletion newTask results with full todos", async () => {
    const todo: Todo = {
      id: "todo-1",
      content: "Implement todo mode",
      status: "in-progress",
      priority: "medium",
    };
    const { store, completeSubtask } = makeCompletingStore({
      id: "assistant-1",
      role: "assistant",
      parts: [
        { type: "step-start" },
        {
          type: "tool-attemptCompletion",
          toolCallId: "attempt-tool-1",
          state: "output-available",
          input: {
            result: {
              summary: "Done.",
              todoUpdates: [{ id: "todo-1", status: "completed" }],
            },
          },
        },
      ],
    } as Message);
    const lifecycle = new ManagedToolCallLifeCycle(
      store as never,
      { toolName: "newTask", toolCallId: "tool-call-1" },
      new AbortController().signal,
    );

    lifecycle.execute({
      agentType: "attemptTodoCompletion",
      _meta: {
        uid: "subtask-1",
        todos: [todo],
      },
    });
    await vi.waitFor(() => expect(lifecycle.status).toBe("execute:streaming"));

    completeSubtask();

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(lifecycle.complete.result).toEqual({
      result: {
        summary: "Done.",
        todos: [
          {
            ...todo,
            status: "completed",
          },
        ],
      },
    });
  });

  it("completes attemptTodoCompletion newTask with an error when resolving todos fails", async () => {
    const todo: Todo = {
      id: "todo-1",
      content: "Implement todo mode",
      status: "in-progress",
      priority: "medium",
    };
    const { store, completeSubtask } = makeCompletingStore({
      id: "assistant-1",
      role: "assistant",
      parts: [
        { type: "step-start" },
        {
          type: "tool-attemptCompletion",
          toolCallId: "attempt-tool-1",
          state: "output-available",
          input: {
            result: {
              summary: "Missing todo updates.",
            },
          },
        },
      ],
    } as Message);
    const lifecycle = new ManagedToolCallLifeCycle(
      store as never,
      { toolName: "newTask", toolCallId: "tool-call-1" },
      new AbortController().signal,
    );

    lifecycle.execute({
      agentType: "attemptTodoCompletion",
      _meta: {
        uid: "subtask-1",
        todos: [todo],
      },
    });
    await vi.waitFor(() => expect(lifecycle.status).toBe("execute:streaming"));

    expect(() => completeSubtask()).not.toThrow();

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(lifecycle.complete.result).toEqual({
      error: "Todo audit failed",
    });
  });

  it("aborts a streaming newTask without double-transitioning", async () => {
    const lifecycle = await makeStreamingNewTaskLifecycle();

    expect(() => lifecycle.abort("user-abort")).not.toThrow();
    expect(lifecycle.status).toBe("complete");
    expect(lifecycle.complete.reason).toBe("user-abort");
  });

  it("completes a streaming newTask when the outer abort signal fires", async () => {
    const outerAbortController = new AbortController();
    const lifecycle = await makeStreamingNewTaskLifecycle(
      outerAbortController.signal,
    );

    outerAbortController.abort("user-abort");

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(lifecycle.complete.reason).toBe("user-abort");
  });
});

describe("background subagent job lifecycle", () => {
  it.each([true, undefined])(
    "launches and registers a background subagent through the shared manager (background: %s)",
    async (background) => {
      const { store, tasks } = makeJobStore();
      tasks.set("child", {
        id: "child",
        parentId: "parent",
        background: false,
        status: "pending-model",
      } as Task);
      const manager = BackgroundJobManager.forStore(store);
      const lifecycle = new ManagedToolCallLifeCycle(
        store,
        { toolName: "newTask", toolCallId: "start" },
        new AbortController().signal,
      );
      vi.stubGlobal("POCHI_HOME_DIR", "/home/me");
      try {
        lifecycle.execute(
          {
            background,
            agentType: "explore",
            description: "Review the tests",
            _meta: { uid: "child" },
          },
          { taskId: "parent" },
        );
        await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
        expect(lifecycle.complete.result).toEqual(
          expect.objectContaining({
            backgroundJobId: "bgjob-task-child",
            result: expect.stringContaining(
              "/home/me/.pochi/tasks/parent/background-jobs/bgjob-task-child.md",
            ),
          }),
        );
        expect(manager.getJobsForTask("parent")).toEqual([
          expect.objectContaining({
            taskId: "child",
            agentType: "explore",
            title: "Review the tests",
            status: "running",
          }),
        ]);
      } finally {
        vi.unstubAllGlobals();
        await manager.dispose();
      }
    },
  );

  it("does not launch after cancellation during shared state persistence", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const set = vi.fn(() => pending);
    const { store, tasks } = makeJobStore();
    tasks.set("child", {
      id: "child",
      parentId: "parent",
      background: false,
      status: "pending-model",
    } as Task);
    const manager = BackgroundJobManager.forStore(store);
    vi.spyOn(manager, "start").mockImplementation(() => {});
    manager.initialize({
      blobStore: {} as never,
      adaptor: {
        getRequestGetters: () => ({ getLLM: () => ({ id: "test" }) as never }),
        executeToolCall: vi.fn(),
      },
      stateStore: { read: () => undefined, set },
    });
    const lifecycle = new ManagedToolCallLifeCycle(
      store as never,
      { toolName: "newTask", toolCallId: "start" },
      new AbortController().signal,
    );
    lifecycle.execute(
      { background: true, _meta: { uid: "child" } },
      { taskId: "parent" },
    );
    const settled = (
      lifecycle as unknown as { state: { executeJob: Promise<void> } }
    ).state.executeJob.catch(() => undefined);
    await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
    lifecycle.abort("user-abort");
    release();
    await settled;
    expect(lifecycle.complete.reason).toBe("user-abort");
    expect(store.commit).not.toHaveBeenCalled();
    await manager.dispose();
  });

  it.each([true, false])(
    "validates job ownership before stopping (owned: %s)",
    async (owned) => {
      const commit = vi.fn();
      const store = {
        storeId: "store",
        commit,
        query: vi.fn((query: { label?: string }) =>
          query.label === "backgroundJobs" || query.label === "messages"
            ? []
            : {
                id: "0x123456",
                parentId: owned ? "parent" : "other",
                background: true,
                status: "pending-model",
              },
        ),
      };
      const lifecycle = new ManagedToolCallLifeCycle(
        store as never,
        { toolName: "killBackgroundJob", toolCallId: "kill" },
        new AbortController().signal,
      );
      lifecycle.execute(
        { backgroundJobId: "bgjob-task-0x123456" },
        { taskId: "parent" },
      );
      await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
      if (owned) {
        expect(lifecycle.complete.result).toEqual({ success: true });
        expect(commit).toHaveBeenCalledWith(
          expect.objectContaining({
            args: expect.objectContaining({
              id: "0x123456",
              error: expect.objectContaining({ kind: "AbortError" }),
            }),
          }),
        );
      } else {
        expect(lifecycle.complete.result).toEqual({
          error: expect.stringContaining("not found"),
        });
        expect(commit).not.toHaveBeenCalled();
      }
    },
  );
});

describe("foreground background handoff", () => {
  async function setup() {
    const task = {
      id: "subtask-1",
      parentId: "parent",
      status: "pending-tool",
      background: false,
    } as Task;
    const { store, tasks } = makeJobStore();
    tasks.set(task.id, task);
    const lifecycle = new ManagedToolCallLifeCycle(
      store as never,
      { toolName: "newTask", toolCallId: "call" },
      new AbortController().signal,
    );
    lifecycle.execute({ background: false, _meta: { uid: task.id } });
    await vi.waitFor(() => expect(lifecycle.status).toBe("execute:streaming"));
    return { lifecycle, store, task };
  }

  it("waits for foreground completion and coalesces repeated clicks", async () => {
    const { lifecycle, store, task } = await setup();
    let finish!: () => void;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const result = lifecycle.moveToBackground(task.id, "explore", stop);
    expect(lifecycle.moveToBackground(task.id, "explore", stop)).toBe(result);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(store.commit).not.toHaveBeenCalled();
    expect(lifecycle.status).toBe("execute:streaming");
    finish();
    await result;
    expect(store.commit).toHaveBeenCalledOnce();
    expect(lifecycle.complete.result).toEqual(
      expect.objectContaining({ backgroundJobId: "bgjob-task-subtask-1" }),
    );
  });

  it("forwards the requested model to the background handoff", async () => {
    const { lifecycle, store, task } = await setup();
    const manager = BackgroundJobManager.forStore(store);
    const handoff = vi.spyOn(manager, "backgroundSubTask");
    try {
      await lifecycle.moveToBackground(
        task.id,
        "explore",
        async () => {},
        "pochi/fast-model",
      );
      expect(handoff).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: task.id,
          agentType: "explore",
          model: "pochi/fast-model",
        }),
        expect.anything(),
      );
    } finally {
      handoff.mockRestore();
    }
  });

  it("returns the subagent's transcript path after the handoff", async () => {
    vi.stubGlobal("POCHI_HOME_DIR", "/home/me");
    try {
      const { lifecycle, task } = await setup();
      await lifecycle.moveToBackground(task.id, "explore", async () => {});
      expect(lifecycle.complete.result).toEqual(
        expect.objectContaining({
          result: expect.stringContaining(
            "/home/me/.pochi/tasks/parent/background-jobs/bgjob-task-subtask-1.md",
          ),
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports a stop failure without starting background execution", async () => {
    const { lifecycle, store, task } = await setup();
    await expect(
      lifecycle.moveToBackground(task.id, "explore", async () => {
        throw new Error("stop failed");
      }),
    ).rejects.toThrow("stop failed");
    expect(store.commit).not.toHaveBeenCalled();
    expect(lifecycle.complete.result).toEqual({ error: "stop failed" });
  });

  it("does not hand off after cancellation while stopping", async () => {
    const { lifecycle, store, task } = await setup();
    await expect(
      lifecycle.moveToBackground(task.id, "explore", async () => {
        lifecycle.abort();
      }),
    ).rejects.toThrow("cancelled");
    expect(store.commit).not.toHaveBeenCalled();
    expect(lifecycle.complete.reason).toBe("user-abort");
  });

  it("does not hand off after the foreground tool reports an error while stopping", async () => {
    const { lifecycle, store, task } = await setup();
    await expect(
      lifecycle.moveToBackground(task.id, "explore", async () => {
        const streaming = lifecycle.streamingResult;
        if (streaming?.toolName === "newTask")
          streaming.throws("step limit reached");
      }),
    ).rejects.toThrow("cancelled");
    expect(store.commit).not.toHaveBeenCalled();
    expect(lifecycle.complete.result).toEqual({ error: "step limit reached" });
  });

  it("fails on timeout instead of starting a second executor", async () => {
    const { lifecycle, store, task } = await setup();
    vi.useFakeTimers();
    try {
      const result = lifecycle.moveToBackground(
        task.id,
        "explore",
        () => new Promise<void>(() => {}),
      );
      const rejected = expect(result).rejects.toThrow("Timed out");
      await vi.advanceTimersByTimeAsync(10000);
      await rejected;
      expect(store.commit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ManagedToolCallLifeCycle sendMessage routing", () => {
  it("routes non-local taskId to vscodeHost.sendMessageToTask for spawned top-level tasks", async () => {
    vscodeHostMock.sendMessageToTask = vi.fn(async () => ({
      success: true,
      status: "interrupted",
      taskId: "spawned-1",
    }));
    const { store } = makeJobStore();
    const lifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "sendMessage", toolCallId: "sm-1" },
      new AbortController().signal,
    );

    lifecycle.execute(
      {
        taskId: "spawned-1",
        message: "Use vitest instead of mocha.",
        interrupt: true,
      },
      { taskId: "parent-1" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.sendMessageToTask).toHaveBeenCalledWith({
      targetTaskId: "spawned-1",
      senderTaskId: "parent-1",
      message: "Use vitest instead of mocha.",
      interrupt: true,
    });
    expect(lifecycle.complete.reason).toBe("execute-finish");
    expect(lifecycle.complete.result).toEqual({
      success: true,
      status: "interrupted",
      taskId: "spawned-1",
    });
  });

  it("keeps local background subagents on BackgroundJobManager without calling vscodeHost", async () => {
    vscodeHostMock.sendMessageToTask = vi.fn();
    const { store, tasks } = makeJobStore();
    tasks.set("sub-1", {
      id: "sub-1",
      parentId: "parent-1",
      background: true,
      status: "completed",
      todos: [],
      cwd: "/repo",
    } as unknown as Task);
    const lifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "sendMessage", toolCallId: "sm-sub" },
      new AbortController().signal,
    );

    lifecycle.execute(
      { taskId: "sub-1", message: "Check one more file." },
      { taskId: "parent-1" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.sendMessageToTask).not.toHaveBeenCalled();
    expect(lifecycle.complete.result).toEqual({
      success: true,
      status: "resumed",
      taskId: "sub-1",
    });
  });

  it("keeps prefixed background job IDs on BackgroundJobManager", async () => {
    vscodeHostMock.sendMessageToTask = vi.fn();
    const { store } = makeJobStore();
    const lifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "sendMessage", toolCallId: "sm-cmd" },
      new AbortController().signal,
    );

    lifecycle.execute(
      { taskId: "bgjob-cmd-123", message: "hello" },
      { taskId: "parent-1" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(vscodeHostMock.sendMessageToTask).not.toHaveBeenCalled();
    expect(lifecycle.complete.result).toEqual({
      error:
        'Failed to execute tool: "bgjob-cmd-123" is not a background subagent. sendMessage only supports background subagents.',
    });
  });

  it("rejects self-messaging and empty messages before calling vscodeHost", async () => {
    vscodeHostMock.sendMessageToTask = vi.fn();
    const { store } = makeJobStore();

    const selfLifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "sendMessage", toolCallId: "sm-self" },
      new AbortController().signal,
    );
    selfLifecycle.execute(
      { taskId: "parent-1", message: "Loop" },
      { taskId: "parent-1" },
    );
    await vi.waitFor(() => expect(selfLifecycle.status).toBe("complete"));
    expect(selfLifecycle.complete.result).toEqual({
      error: "Failed to execute tool: A task cannot send a message to itself.",
    });

    const emptyLifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "sendMessage", toolCallId: "sm-empty" },
      new AbortController().signal,
    );
    emptyLifecycle.execute(
      { taskId: "spawned-1", message: "   \n " },
      { taskId: "parent-1" },
    );
    await vi.waitFor(() => expect(emptyLifecycle.status).toBe("complete"));
    expect(emptyLifecycle.complete.result).toEqual({
      error: "Failed to execute tool: The message is empty.",
    });
    expect(vscodeHostMock.sendMessageToTask).not.toHaveBeenCalled();
  });

  it("surfaces host routing errors as tool errors", async () => {
    vscodeHostMock.sendMessageToTask = vi.fn(async () => {
      throw new Error(
        'Task with taskId "other-task" not found or was not spawned by this task.',
      );
    });
    const { store } = makeJobStore();
    const lifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "sendMessage", toolCallId: "sm-err" },
      new AbortController().signal,
    );

    lifecycle.execute(
      { taskId: "other-task", message: "Hello" },
      { taskId: "parent-1" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(lifecycle.complete.result).toEqual({
      error:
        'Failed to execute tool: Task with taskId "other-task" not found or was not spawned by this task.',
    });
  });

  it("surfaces serialized host error results as tool errors", async () => {
    vscodeHostMock.sendMessageToTask = vi.fn(async () => ({
      error:
        'Task with taskId "other-task" not found or was not spawned by this task.',
    }));
    const { store } = makeJobStore();
    const lifecycle = new ManagedToolCallLifeCycle(
      store,
      { toolName: "sendMessage", toolCallId: "sm-err-result" },
      new AbortController().signal,
    );

    lifecycle.execute(
      { taskId: "other-task", message: "Hello" },
      { taskId: "parent-1" },
    );

    await vi.waitFor(() => expect(lifecycle.status).toBe("complete"));
    expect(lifecycle.complete.result).toEqual({
      error:
        'Failed to execute tool: Task with taskId "other-task" not found or was not spawned by this task.',
    });
  });
});
