// @vitest-environment node
import { encodeStoreId } from "@getpochi/common/store-id-utils";
import { readMediaFile } from "@getpochi/common/tool-utils";
import type { McpStatus } from "@getpochi/common/mcp-utils";
import type {
  DisplayModel,
  McpConfigOverride,
  ValidCustomAgentFile,
} from "@getpochi/common/vscode-webui-bridge";
import { serializeThreadSignalWithSnapshot } from "@getpochi/common/vscode-webui-bridge/thread-signal";
import { BackgroundJobManager, catalog, findBlob } from "@getpochi/livekit";
import { MediaOutput } from "@getpochi/tools";
import { signal } from "@preact/signals-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserSessionManager } from "./browser-session-manager";
import { blobStore } from "./remote-blob-store";
import { vscodeHost } from "./vscode";
import { VscodeRunningTaskAdaptor } from "./vscode-running-task-adaptor";

const settings = vi.hoisted(() => ({ selectedModel: { id: "pochi/text" } }));
vi.mock("../features/settings/store", () => ({
  useSettingsStore: { getState: () => settings },
}));
vi.mock("./vscode", () => ({
  vscodeHost: {
    executeToolCall: vi.fn(),
    readModelList: vi.fn(),
    readMcpStatus: vi.fn(),
    readMcpConfigOverride: vi.fn(),
    readCustomAgents: vi.fn(),
    readSkills: vi.fn(),
    readEffectiveContextWindow: vi.fn(),
    readEnvironment: vi.fn(),
    finalizeSubagentWorktree: vi.fn(),
    readBrowserAgentSettings: vi.fn(),
  },
}));
vi.mock("./browser-session-manager", () => ({
  browserSessionManager: {
    isRegistered: vi.fn(),
    registerSession: vi.fn(),
    unregisterSession: vi.fn(),
  },
}));
vi.mock("./remote-blob-store", () => ({
  blobStore: { protocol: "https:", put: vi.fn(), get: vi.fn() },
}));

const models: DisplayModel[] = [
  {
    type: "vendor",
    id: "pochi/text",
    name: "Text model",
    vendorId: "pochi",
    modelId: "text",
    options: {},
    getCredentials: async () => ({}),
  },
  {
    type: "vendor",
    id: "pochi/vision",
    name: "Vision model",
    vendorId: "pochi",
    modelId: "vision",
    options: {},
    contentType: ["image/png"],
    getCredentials: async () => ({}),
  },
];
const agents: ValidCustomAgentFile[] = ["text", "vision", "missing"].map(
  (name) => ({
    name,
    description: name,
    systemPrompt: name,
    filePath: `${name}.md`,
    model: `pochi/${name}`,
  }),
);

describe("VscodeRunningTaskAdaptor media", () => {
  let adaptor: VscodeRunningTaskAdaptor;

  beforeEach(async () => {
    vi.resetAllMocks();
    settings.selectedModel.id = "pochi/text";
    vi.mocked(vscodeHost.readModelList).mockResolvedValue({
      modelList: serializeThreadSignalWithSnapshot(signal(models)),
      isLoading: serializeThreadSignalWithSnapshot(signal(false)),
      reload: vi.fn(async () => {}),
    });
    vi.mocked(vscodeHost.readMcpStatus).mockResolvedValue(
      serializeThreadSignalWithSnapshot(
        signal({ connections: {}, toolset: {}, instructions: "" }),
      ),
    );
    vi.mocked(vscodeHost.readCustomAgents).mockResolvedValue(
      serializeThreadSignalWithSnapshot(signal(agents)),
    );
    vi.mocked(vscodeHost.readSkills).mockResolvedValue(
      serializeThreadSignalWithSnapshot(signal([])),
    );
    vi.mocked(vscodeHost.readEffectiveContextWindow).mockResolvedValue(
      serializeThreadSignalWithSnapshot(signal(undefined)),
    );
    vi.mocked(vscodeHost.executeToolCall).mockResolvedValue({
      content: "hello",
      isTruncated: false,
    });
    adaptor = new VscodeRunningTaskAdaptor();
    await adaptor.waitUntilReady();
  });

  afterEach(() => adaptor.dispose());

  function readFile(
    taskId = "child",
    abortSignal = new AbortController().signal,
  ) {
    return adaptor.executeToolCall({
      taskId,
      storeId: "store",
      toolName: "readFile",
      toolCallId: `${taskId}-read`,
      input: { path: "screenshot.png" },
      abortSignal,
      toolPolicies: undefined,
    });
  }

  it.each([
    { selectedModel: "vision", agentType: undefined, expected: ["image/png"] },
    { selectedModel: "text", agentType: "vision", expected: ["image/png"] },
    { selectedModel: "vision", agentType: "text", expected: undefined },
    { selectedModel: "vision", agentType: "missing", expected: ["image/png"] },
  ])(
    "uses the task model's media capabilities ($agentType / $selectedModel)",
    async ({ selectedModel, agentType, expected }) => {
      settings.selectedModel.id = `pochi/${selectedModel}`;
      await adaptor.resolveTaskLLM({
        taskId: "child",
        cwd: "/repo",
        taskState: { parentTaskId: "parent", agentType },
      });
      await readFile();
      expect(
        vi.mocked(vscodeHost.executeToolCall).mock.calls[0][2].contentType,
      ).toEqual(expected);
    },
  );

  it("prefers taskState.model over agentType model and falls back when unavailable", async () => {
    settings.selectedModel.id = "pochi/text";
    await adaptor.resolveTaskLLM({
      taskId: "child",
      cwd: "/repo",
      taskState: {
        parentTaskId: "parent",
        agentType: "text",
        model: "pochi/vision",
      },
    });
    await readFile("child");

    await adaptor.resolveTaskLLM({
      taskId: "child-fallback",
      cwd: "/repo",
      taskState: {
        parentTaskId: "parent",
        agentType: "vision",
        model: "pochi/missing",
      },
    });
    await readFile("child-fallback");

    expect(
      vi
        .mocked(vscodeHost.executeToolCall)
        .mock.calls.map((call) => call[2].contentType),
    ).toEqual([["image/png"], ["image/png"]]);
  });

  it("keeps overrides task-scoped and clears them when a task falls back to the default model", async () => {
    await adaptor.resolveTaskLLM({
      taskId: "child",
      cwd: "/repo",
      taskState: { agentType: "vision" },
    });
    await readFile("child");
    await readFile("sibling");
    await adaptor.resolveTaskLLM({
      taskId: "child",
      cwd: "/repo",
      taskState: {},
    });
    await readFile("child");
    expect(
      vi
        .mocked(vscodeHost.executeToolCall)
        .mock.calls.map((call) => call[2].contentType),
    ).toEqual([["image/png"], undefined, undefined]);
  });

  it("stores image bytes as a blob that the model can load", async () => {
    const data = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const base64 = Buffer.from(data).toString("base64");
    const url = "https://blob.example/screenshot.png";
    const abortSignal = new AbortController().signal;
    settings.selectedModel.id = "pochi/vision";
    vi.mocked(vscodeHost.executeToolCall).mockImplementation(
      async (_tool, _input, options) =>
        readMediaFile("screenshot.png", data, options.contentType ?? []),
    );
    vi.mocked(blobStore.put).mockResolvedValue(url);
    vi.mocked(blobStore.get).mockResolvedValue({ data, mimeType: "image/png" });

    const output = MediaOutput.parse(await readFile("child", abortSignal));

    expect(output).toEqual({ type: "media", mimeType: "image/png", data: url });
    expect(blobStore.put).toHaveBeenCalledWith(data, "image/png", abortSignal);
    expect(
      await findBlob(blobStore, new URL(output.data), output.mimeType)?.data,
    ).toBe(base64);
  });

  it("leaves text results unchanged without creating a blob", async () => {
    expect(await readFile()).toEqual({ content: "hello", isTruncated: false });
    expect(blobStore.put).not.toHaveBeenCalled();
  });
});

describe("VscodeRunningTaskAdaptor task cwd", () => {
  let adaptor: VscodeRunningTaskAdaptor;
  const worktree = "/repo.worktree/subagent-1";

  beforeEach(() => {
    vi.resetAllMocks();
    // Never initializes: these tests don't depend on models or agents.
    const pending = () => new Promise<never>(() => {});
    vi.mocked(vscodeHost.readModelList).mockImplementation(pending);
    vi.mocked(vscodeHost.readMcpStatus).mockImplementation(pending);
    vi.mocked(vscodeHost.readCustomAgents).mockImplementation(pending);
    vi.mocked(vscodeHost.readSkills).mockImplementation(pending);
    vi.mocked(vscodeHost.readEffectiveContextWindow).mockImplementation(
      pending,
    );
    vi.mocked(vscodeHost.executeToolCall).mockResolvedValue({ ok: true });
    adaptor = new VscodeRunningTaskAdaptor();
  });

  afterEach(() => adaptor.dispose());

  it("runs a task's environment and tools in the task's cwd", async () => {
    await adaptor
      .getRequestGetters({ taskId: "child", cwd: worktree })
      .getEnvironment();
    await adaptor.executeToolCall({
      taskId: "child",
      storeId: "store",
      toolName: "readFile",
      toolCallId: "read",
      input: { path: "a.txt" },
      abortSignal: new AbortController().signal,
      toolPolicies: undefined,
      cwd: worktree,
    });
    expect(vi.mocked(vscodeHost.readEnvironment).mock.calls[0][0]).toMatchObject(
      { taskId: "child", cwd: worktree },
    );
    expect(vi.mocked(vscodeHost.executeToolCall).mock.calls[0][2]).toMatchObject(
      { taskId: "child", cwd: worktree },
    );
  });

  it("reports the fate of the task's worktree when it finishes", async () => {
    vi.mocked(vscodeHost.finalizeSubagentWorktree)
      .mockResolvedValueOnce({ path: worktree, branch: "b", removed: true })
      .mockResolvedValueOnce({ path: worktree, branch: "b", removed: false })
      .mockResolvedValueOnce(undefined);
    expect(await adaptor.onTaskFinished("child")).toContain("was removed");
    expect(await adaptor.onTaskFinished("child")).toContain(
      "not applied to the current workspace",
    );
    expect(await adaptor.onTaskFinished("child")).toBeUndefined();
  });
});

describe("VscodeRunningTaskAdaptor browser subagent", () => {
  const storeId = encodeStoreId(null, "parent");

  beforeEach(() => {
    vi.resetAllMocks();
    const pending = () => new Promise<never>(() => {});
    vi.mocked(vscodeHost.readModelList).mockImplementation(pending);
    vi.mocked(vscodeHost.readMcpStatus).mockImplementation(pending);
    vi.mocked(vscodeHost.readCustomAgents).mockImplementation(pending);
    vi.mocked(vscodeHost.readSkills).mockImplementation(pending);
    vi.mocked(vscodeHost.readEffectiveContextWindow).mockImplementation(
      pending,
    );
    vi.mocked(vscodeHost.executeToolCall).mockResolvedValue({ ok: true });
  });

  function executeCommand(
    adaptor: VscodeRunningTaskAdaptor,
    agentType?: string,
    abortSignal = new AbortController().signal,
  ) {
    return adaptor.executeToolCall({
      taskId: "child",
      storeId,
      toolName: "executeCommand",
      toolCallId: "exec",
      input: { command: "agent-browser open" },
      abortSignal,
      toolPolicies: undefined,
      agentType,
    });
  }

  it("runs browser tools in the task's browser session and starts recording", async () => {
    vi.mocked(browserSessionManager.isRegistered).mockReturnValue(false);
    vi.mocked(vscodeHost.readBrowserAgentSettings).mockResolvedValue({
      browserSettings: serializeThreadSignalWithSnapshot(
        signal({
          runtime: { mode: "managed" },
          managedBrowser: { viewport: { width: 1280, height: 720 } },
        } as never),
      ),
    } as never);
    const adaptor = new VscodeRunningTaskAdaptor();

    await executeCommand(adaptor, "browser");

    expect(vi.mocked(vscodeHost.executeToolCall).mock.calls[0][2]).toMatchObject(
      { builtinSubAgentInfo: { type: "browser", sessionId: "child" } },
    );
    await vi.waitFor(() =>
      expect(browserSessionManager.registerSession).toHaveBeenCalledWith(
        "child",
        "parent",
        { viewport: { width: 1280, height: 720 } },
      ),
    );
    adaptor.dispose();
  });

  it("waits for browser settings and registration before executing the command", async () => {
    let finishSettings!: () => void;
    const readingSettings = new Promise<void>((resolve) => {
      finishSettings = resolve;
    });
    vi.mocked(vscodeHost.readBrowserAgentSettings).mockImplementation(
      async () => {
        await readingSettings;
        return {
          browserSettings: serializeThreadSignalWithSnapshot(
            signal({
              runtime: { mode: "managed" },
              managedBrowser: {},
            } as never),
          ),
        } as never;
      },
    );
    let finishRegistration!: () => void;
    const registering = new Promise<void>((resolve) => {
      finishRegistration = resolve;
    });
    vi.mocked(browserSessionManager.registerSession).mockReturnValue(
      registering,
    );
    const adaptor = new VscodeRunningTaskAdaptor();
    const execution = executeCommand(adaptor, "browser");

    try {
      expect(vscodeHost.executeToolCall).not.toHaveBeenCalled();
      finishSettings();
      await vi.waitFor(() =>
        expect(browserSessionManager.registerSession).toHaveBeenCalledOnce(),
      );
      expect(vscodeHost.executeToolCall).not.toHaveBeenCalled();
      finishRegistration();
      await execution;
      expect(vscodeHost.executeToolCall).toHaveBeenCalledOnce();
    } finally {
      finishSettings();
      finishRegistration();
      await execution;
      adaptor.dispose();
    }
  });

  it.each(["aborted", "disposed"] as const)(
    "does not register or execute when %s while reading browser settings",
    async (reason) => {
      let finishSettings!: () => void;
      const readingSettings = new Promise<void>((resolve) => {
        finishSettings = resolve;
      });
      vi.mocked(vscodeHost.readBrowserAgentSettings).mockImplementation(
        async () => {
          await readingSettings;
          return {
            browserSettings: serializeThreadSignalWithSnapshot(
              signal({
                runtime: { mode: "managed" },
                managedBrowser: {},
              } as never),
            ),
          } as never;
        },
      );
      const controller = new AbortController();
      const adaptor = new VscodeRunningTaskAdaptor();
      const execution = executeCommand(
        adaptor,
        "browser",
        controller.signal,
      ).catch((error) => error);

      try {
        expect(vscodeHost.readBrowserAgentSettings).toHaveBeenCalledOnce();
        if (reason === "aborted") controller.abort();
        else adaptor.dispose();
        finishSettings();

        const error = await execution;
        expect(vscodeHost.executeToolCall).not.toHaveBeenCalled();
        expect(browserSessionManager.registerSession).not.toHaveBeenCalled();
        expect(error).toBeInstanceOf(Error);
      } finally {
        finishSettings();
        await execution;
        adaptor.dispose();
      }
    },
  );

  it("leaves other agents' tools alone", async () => {
    const adaptor = new VscodeRunningTaskAdaptor();

    await executeCommand(adaptor, "explore");

    expect(
      vi.mocked(vscodeHost.executeToolCall).mock.calls[0][2]
        .builtinSubAgentInfo,
    ).toBeUndefined();
    expect(browserSessionManager.registerSession).not.toHaveBeenCalled();
    adaptor.dispose();
  });

  it("saves the recording under the parent's newTask call when the task finishes", async () => {
    const store = {
      query: vi
        .fn()
        .mockReturnValueOnce({ parentId: "parent" })
        .mockReturnValueOnce([
          {
            data: {
              parts: [
                {
                  type: "tool-newTask",
                  toolCallId: "new-task-call",
                  state: "output-available",
                  input: { agentType: "browser", _meta: { uid: "child" } },
                  output: { result: "", backgroundJobId: "bgjob-task-child" },
                },
              ],
            },
          },
        ]),
    };
    const adaptor = new VscodeRunningTaskAdaptor(store as never);

    await adaptor.onTaskFinished("child");

    expect(browserSessionManager.unregisterSession).toHaveBeenCalledWith(
      "child",
      "new-task-call",
      store,
    );
    adaptor.dispose();
  });

  it("does not block onTaskFinished when releasing the browser session hangs", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(browserSessionManager.unregisterSession).mockReturnValue(
        new Promise<void>(() => {}),
      );
      const store = {
        query: vi
          .fn()
          .mockReturnValueOnce({ parentId: "parent" })
          .mockReturnValueOnce([
            {
              data: {
                parts: [
                  {
                    type: "tool-newTask",
                    toolCallId: "new-task-call",
                    state: "output-available",
                    input: { agentType: "browser", _meta: { uid: "child" } },
                    output: { result: "", backgroundJobId: "bgjob-task-child" },
                  },
                ],
              },
            },
          ]),
      };
      const adaptor = new VscodeRunningTaskAdaptor(store as never);

      const finishing = adaptor.onTaskFinished("child");
      await vi.advanceTimersByTimeAsync(5_000);
      await finishing;

      expect(vscodeHost.finalizeSubagentWorktree).toHaveBeenCalledWith("child");
      adaptor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases a leftover session when a backgrounded browser task stops while queued", () => {
    let onTaskChange: (() => void) | undefined;
    let status = "pending-model";
    const store = {
      query: vi.fn((query: { label?: string }) => {
        if (query === catalog.queries.backgroundTasks$) {
          return [{ id: "child", parentId: "parent", background: true, status }];
        }
        if (query.label === "task") {
          return { id: "child", parentId: "parent", background: true, status };
        }
        if (query.label === "messages") {
          return [
            {
              data: {
                parts: [
                  {
                    type: "tool-newTask",
                    toolCallId: "new-task-call",
                    state: "output-available",
                    input: {
                      agentType: "browser",
                      background: false,
                      _meta: { uid: "child" },
                    },
                    output: { result: "", backgroundJobId: "bgjob-task-child" },
                  },
                ],
              },
            },
          ];
        }
        return [];
      }),
      subscribe: vi.fn((_query: unknown, listener: () => void) => {
        onTaskChange = listener;
        return () => {};
      }),
    };
    vi.mocked(browserSessionManager.isRegistered).mockReturnValue(true);
    const adaptor = new VscodeRunningTaskAdaptor(store as never);
    BackgroundJobManager.forStore(store as never).registerTask("child", {
      parentTaskId: "parent",
      agentType: "browser",
    });

    expect(browserSessionManager.unregisterSession).not.toHaveBeenCalled();

    status = "failed";
    onTaskChange?.();

    expect(browserSessionManager.unregisterSession).toHaveBeenCalledWith(
      "child",
      "new-task-call",
      store,
    );
    adaptor.dispose();
  });
});

describe("VscodeRunningTaskAdaptor task-scoped MCP", () => {
  const mcpStatus: McpStatus = {
    connections: {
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
    },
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

  let adaptor: VscodeRunningTaskAdaptor;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.mocked(vscodeHost.readModelList).mockResolvedValue({
      modelList: serializeThreadSignalWithSnapshot(signal(models)),
      isLoading: serializeThreadSignalWithSnapshot(signal(false)),
      reload: vi.fn(async () => {}),
    });
    vi.mocked(vscodeHost.readMcpStatus).mockResolvedValue(
      serializeThreadSignalWithSnapshot(signal(mcpStatus)),
    );
    vi.mocked(vscodeHost.readCustomAgents).mockResolvedValue(
      serializeThreadSignalWithSnapshot(signal(agents)),
    );
    vi.mocked(vscodeHost.readSkills).mockResolvedValue(
      serializeThreadSignalWithSnapshot(signal([])),
    );
    vi.mocked(vscodeHost.readEffectiveContextWindow).mockResolvedValue(
      serializeThreadSignalWithSnapshot(signal(undefined)),
    );
    adaptor = new VscodeRunningTaskAdaptor();
    await adaptor.waitUntilReady();
  });

  afterEach(() => adaptor.dispose());

  it("inherits the parent task mcpConfigOverride for background subagents and fork agents", async () => {
    const parentOverride = signal<McpConfigOverride | undefined>({
      context7: { disabledTools: ["getLibraryDocs"] },
    });
    vi.mocked(vscodeHost.readMcpConfigOverride).mockResolvedValue({
      value: serializeThreadSignalWithSnapshot(parentOverride),
      setMcpConfigOverride: vi.fn(async (v) => v),
    });

    const getters = adaptor.getRequestGetters({
      taskId: "fork-1",
      parentTaskId: "parent-1",
      cwd: "/repo",
    });

    const mcpInfo = await getters.getMcpInfo();
    expect(vscodeHost.readMcpConfigOverride).toHaveBeenCalledExactlyOnceWith(
      "parent-1",
    );
    expect(Object.keys(mcpInfo.toolset)).toEqual([
      "resolveLibraryId",
      "webFetch",
    ]);
    expect(mcpInfo.instructions).toBe(
      "# Instructions from context7 mcp server\nUse Context7 docs.",
    );

    // Subsequent calls and sibling children reuse the cached ThreadSignal and see updates.
    parentOverride.value = {
      github: { disabledTools: [] },
    };
    const siblingGetters = adaptor.getRequestGetters({
      taskId: "subagent-2",
      parentTaskId: "parent-1",
      cwd: "/repo",
    });
    const updatedInfo = await siblingGetters.getMcpInfo();
    expect(vscodeHost.readMcpConfigOverride).toHaveBeenCalledTimes(1);
    expect(Object.keys(updatedInfo.toolset)).toEqual([
      "listIssues",
      "webFetch",
    ]);
    expect(updatedInfo.instructions).toBe(
      "# Instructions from github mcp server\nUse GitHub tools.",
    );
  });

  it("falls back to global MCP info when the parent override is absent or empty", async () => {
    const override = signal<McpConfigOverride | undefined>(undefined);
    vi.mocked(vscodeHost.readMcpConfigOverride).mockResolvedValue({
      value: serializeThreadSignalWithSnapshot(override),
      setMcpConfigOverride: vi.fn(async (v) => v),
    });

    const getters = adaptor.getRequestGetters({
      taskId: "child",
      parentTaskId: "parent-empty",
      cwd: "/repo",
    });

    expect(await getters.getMcpInfo()).toEqual({
      toolset: mcpStatus.toolset,
      instructions: mcpStatus.instructions,
    });

    override.value = {};
    expect(await getters.getMcpInfo()).toEqual({
      toolset: mcpStatus.toolset,
      instructions: mcpStatus.instructions,
    });
  });

  it("falls back to taskId when parentTaskId is not provided", async () => {
    vi.mocked(vscodeHost.readMcpConfigOverride).mockResolvedValue({
      value: serializeThreadSignalWithSnapshot(
        signal<McpConfigOverride | undefined>({
          github: { disabledTools: [] },
        }),
      ),
      setMcpConfigOverride: vi.fn(async (v) => v),
    });

    const mcpInfo = await adaptor
      .getRequestGetters({ taskId: "standalone", cwd: "/repo" })
      .getMcpInfo();

    expect(vscodeHost.readMcpConfigOverride).toHaveBeenCalledWith("standalone");
    expect(Object.keys(mcpInfo.toolset)).toEqual(["listIssues", "webFetch"]);
  });

  it("retries reading mcpConfigOverride after a transient failure", async () => {
    vi.mocked(vscodeHost.readMcpConfigOverride)
      .mockRejectedValueOnce(new Error("rpc unavailable"))
      .mockResolvedValueOnce({
        value: serializeThreadSignalWithSnapshot(
          signal<McpConfigOverride | undefined>({
            github: { disabledTools: [] },
          }),
        ),
        setMcpConfigOverride: vi.fn(async (v) => v),
      });

    const getters = adaptor.getRequestGetters({
      taskId: "child",
      parentTaskId: "parent-retry",
      cwd: "/repo",
    });

    await expect(getters.getMcpInfo()).rejects.toThrow("rpc unavailable");
    const mcpInfo = await getters.getMcpInfo();
    expect(vscodeHost.readMcpConfigOverride).toHaveBeenCalledTimes(2);
    expect(Object.keys(mcpInfo.toolset)).toEqual(["listIssues", "webFetch"]);
  });

  it("rejects fail-closed and does not attach a signal subscription if disposed while readMcpConfigOverride is in flight", async () => {
    let resolveRead!: (value: {
      value: ReturnType<typeof serializeThreadSignalWithSnapshot<McpConfigOverride | undefined>>;
      setMcpConfigOverride: (v: McpConfigOverride) => Promise<McpConfigOverride>;
    }) => void;
    const startSpy = vi.fn();
    vi.mocked(vscodeHost.readMcpConfigOverride).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );

    const pending = adaptor
      .getRequestGetters({
        taskId: "child",
        parentTaskId: "parent-disposed",
        cwd: "/repo",
      })
      .getMcpInfo();

    adaptor.dispose();
    resolveRead({
      value: { initial: { github: { disabledTools: [] } }, start: startSpy },
      setMcpConfigOverride: vi.fn(async (v) => v),
    });

    await expect(pending).rejects.toThrow("Background task adaptor is disposed.");
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("rejects fail-closed when getMcpInfo is called after dispose", async () => {
    adaptor.dispose();
    await expect(
      adaptor
        .getRequestGetters({
          taskId: "child",
          parentTaskId: "parent-after-dispose",
          cwd: "/repo",
        })
        .getMcpInfo(),
    ).rejects.toThrow("Background task adaptor is disposed.");
    expect(vscodeHost.readMcpConfigOverride).not.toHaveBeenCalled();
  });

  it("captures host mcpConfigOverride updates made between read and signal subscription", async () => {
    const parentOverride = signal<McpConfigOverride | undefined>(undefined);
    const serialized = serializeThreadSignalWithSnapshot(parentOverride);
    // Simulate a host write happening after readMcpConfigOverride returns
    // `initial` (undefined) but before the client calls `start()`.
    parentOverride.value = {
      context7: { disabledTools: ["getLibraryDocs"] },
    };
    vi.mocked(vscodeHost.readMcpConfigOverride).mockResolvedValueOnce({
      value: serialized,
      setMcpConfigOverride: vi.fn(async (v) => v),
    });

    const mcpInfo = await adaptor
      .getRequestGetters({
        taskId: "fork-1",
        parentTaskId: "parent-race",
        cwd: "/repo",
      })
      .getMcpInfo();

    expect(Object.keys(mcpInfo.toolset)).toEqual([
      "resolveLibraryId",
      "webFetch",
    ]);
    expect(mcpInfo.instructions).toBe(
      "# Instructions from context7 mcp server\nUse Context7 docs.",
    );
  });
});
