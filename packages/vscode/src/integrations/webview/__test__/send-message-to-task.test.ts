import * as assert from "node:assert";
import type {
  DeliverExternalMessageParams,
  SendMessageToTaskResult,
  SpawnedTaskMetadata,
} from "@getpochi/common/vscode-webui-bridge";
import { describe, it } from "mocha";
import sinon from "sinon";
import {
  type SendMessageToTaskDeps,
  bindPanelOwnershipHostApi,
  createPanelWaiterRegistry,
  deliverExternalMessageToPanel,
  openTaskWithOwnership,
  routeSendMessageToTask,
} from "../send-message-to-task";

function createDeps(
  overrides: Partial<SendMessageToTaskDeps> = {},
): SendMessageToTaskDeps & {
  getSpawnedBy: sinon.SinonStub<[string], SpawnedTaskMetadata | undefined>;
  hasPanel: sinon.SinonStub<[string], boolean>;
  reopenPanel: sinon.SinonStub<[string, string], Promise<void>>;
  deliverToPanel: sinon.SinonStub<
    [string, DeliverExternalMessageParams, number],
    Promise<SendMessageToTaskResult>
  >;
} {
  return {
    getSpawnedBy: sinon.stub<[string], SpawnedTaskMetadata | undefined>().returns({
      parentTaskId: "parent-1",
      cwd: "/repo",
    }),
    hasPanel: sinon.stub<[string], boolean>().returns(true),
    reopenPanel: sinon.stub<[string, string], Promise<void>>().resolves(),
    deliverToPanel: sinon
      .stub<
        [string, DeliverExternalMessageParams, number],
        Promise<SendMessageToTaskResult>
      >()
      .callsFake(async (taskId) => ({
        success: true,
        status: "queued",
        taskId,
      })),
    reopeningPanels: new Map(),
    timeoutMs: 5_000,
    ...overrides,
  } as ReturnType<typeof createDeps>;
}

describe("routeSendMessageToTask", () => {
  it("delivers directly to an open spawned top-level task without reopening", async () => {
    const deps = createDeps();
    const result = await routeSendMessageToTask(
      {
        targetTaskId: "child-1",
        senderTaskId: "parent-1",
        message: "Focus on the parser tests.",
        interrupt: true,
      },
      deps,
    );

    assert.deepStrictEqual(result, {
      success: true,
      status: "queued",
      taskId: "child-1",
    });
    assert.strictEqual(deps.reopenPanel.called, false);
    assert.strictEqual(deps.deliverToPanel.calledOnce, true);
    const [uid, payload, remainingMs] = deps.deliverToPanel.firstCall.args;
    assert.strictEqual(uid, "child-1");
    assert.deepStrictEqual(payload, {
      taskId: "child-1",
      message: "Focus on the parser tests.",
      interrupt: true,
    });
    assert.ok(remainingMs > 0 && remainingMs <= 5_000);
  });

  it("defaults interrupt to false when omitted", async () => {
    const deps = createDeps();
    await routeSendMessageToTask(
      {
        targetTaskId: "child-1",
        senderTaskId: "parent-1",
        message: "Continue when ready.",
      },
      deps,
    );

    assert.strictEqual(deps.deliverToPanel.firstCall.args[1].interrupt, false);
  });

  it("reopens a closed spawned task in its recorded worktree cwd before delivering", async () => {
    const deps = createDeps();
    deps.getSpawnedBy.returns({
      parentTaskId: "parent-1",
      cwd: "/repo.worktree/feature-a",
    });
    deps.hasPanel.returns(false);
    deps.deliverToPanel.resolves({
      success: true,
      status: "resumed",
      taskId: "child-wt",
    });

    const result = await routeSendMessageToTask(
      {
        targetTaskId: "child-wt",
        senderTaskId: "parent-1",
        message: "Re-run the linter.",
      },
      deps,
    );

    assert.deepStrictEqual(result, {
      success: true,
      status: "resumed",
      taskId: "child-wt",
    });
    assert.strictEqual(deps.reopenPanel.calledOnce, true);
    assert.deepStrictEqual(deps.reopenPanel.firstCall.args, [
      "child-wt",
      "/repo.worktree/feature-a",
    ]);
    assert.strictEqual(deps.deliverToPanel.calledAfter(deps.reopenPanel), true);
  });

  it("deduplicates concurrent reopenPanel calls for the same closed task", async () => {
    let finishReopen!: () => void;
    const reopenPromise = new Promise<void>((resolve) => {
      finishReopen = resolve;
    });
    const deps = createDeps();
    deps.hasPanel.returns(false);
    deps.reopenPanel.returns(reopenPromise);

    const first = routeSendMessageToTask(
      {
        targetTaskId: "child-1",
        senderTaskId: "parent-1",
        message: "First follow-up",
      },
      deps,
    );
    const second = routeSendMessageToTask(
      {
        targetTaskId: "child-1",
        senderTaskId: "parent-1",
        message: "Second follow-up",
      },
      deps,
    );

    assert.strictEqual(deps.reopenPanel.calledOnce, true);
    finishReopen();
    await Promise.all([first, second]);

    assert.strictEqual(deps.deliverToPanel.calledTwice, true);
    assert.strictEqual(deps.reopeningPanels?.size, 0);
  });

  it("wraps reopen failures and clears reopening state so subsequent retries run", async () => {
    const deps = createDeps();
    deps.hasPanel.returns(false);
    deps.reopenPanel.onFirstCall().rejects(new Error("worktree deleted"));
    deps.reopenPanel.onSecondCall().resolves();

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "child-1",
          senderTaskId: "parent-1",
          message: "Check status",
        },
        deps,
      ),
      /Failed to reopen target task "child-1": worktree deleted/,
    );
    assert.strictEqual(deps.reopeningPanels?.size, 0);
    assert.strictEqual(deps.deliverToPanel.called, false);

    await routeSendMessageToTask(
      {
        targetTaskId: "child-1",
        senderTaskId: "parent-1",
        message: "Retry check",
      },
      deps,
    );
    assert.strictEqual(deps.reopenPanel.calledTwice, true);
    assert.strictEqual(deps.deliverToPanel.calledOnce, true);
  });

  it("rejects unauthorized callers and unknown tasks", async () => {
    const deps = createDeps();
    deps.getSpawnedBy.withArgs("child-1").returns({
      parentTaskId: "other-parent",
      cwd: "/repo",
    });
    deps.getSpawnedBy.withArgs("unknown").returns(undefined);

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "child-1",
          senderTaskId: "parent-1",
          message: "Unauthorized",
        },
        deps,
      ),
      /not found or was not spawned by this task/,
    );

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "unknown",
          senderTaskId: "parent-1",
          message: "Unknown",
        },
        deps,
      ),
      /not found or was not spawned by this task/,
    );
    assert.strictEqual(deps.deliverToPanel.called, false);
  });

  it("rejects self-messaging, empty messages, and missing task IDs", async () => {
    const deps = createDeps();

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "parent-1",
          senderTaskId: "parent-1",
          message: "Loop",
        },
        deps,
      ),
      /cannot send a message to itself/,
    );

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "child-1",
          senderTaskId: "parent-1",
          message: "   \n\t ",
        },
        deps,
      ),
      /message is empty/,
    );

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "",
          senderTaskId: "parent-1",
          message: "Hello",
        },
        deps,
      ),
      /Target taskId is required/,
    );

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "child-1",
          senderTaskId: "",
          message: "Hello",
        },
        deps,
      ),
      /Sender taskId is required/,
    );
    assert.strictEqual(deps.deliverToPanel.called, false);
  });

  it("passes serialized target webview error results back to the caller", async () => {
    const deps = createDeps({
      getSpawnedBy: sinon
        .stub()
        .returns({ parentTaskId: "parent-1", cwd: "/repo" }),
      deliverToPanel: sinon.stub().resolves({
        error: 'Target task "child-1" has no available model selected.',
      }),
    });

    const result = await routeSendMessageToTask(
      {
        targetTaskId: "child-1",
        senderTaskId: "parent-1",
        message: "Continue",
      },
      deps,
    );

    assert.deepStrictEqual(result, {
      error: 'Target task "child-1" has no available model selected.',
    });
  });

  it("times out a stalled reopenPanel, clears reopeningPanels entry, and lets a retry succeed", async () => {
    const reopeningPanels = new Map<string, Promise<void>>();
    const reopenStub = sinon.stub<[string, string], Promise<void>>();
    reopenStub.onFirstCall().returns(new Promise<void>(() => undefined));
    reopenStub.onSecondCall().resolves();

    const deps = createDeps({
      hasPanel: sinon.stub().returns(false),
      reopenPanel: reopenStub,
      reopeningPanels,
      timeoutMs: 25,
    });

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "child-1",
          senderTaskId: "parent-1",
          message: "Wake up",
        },
        deps,
      ),
      /Timed out reopening target task "child-1"/,
    );
    assert.strictEqual(reopeningPanels.has("child-1"), false);
    assert.strictEqual(deps.deliverToPanel.called, false);

    const retryResult = await routeSendMessageToTask(
      {
        targetTaskId: "child-1",
        senderTaskId: "parent-1",
        message: "Wake up again",
      },
      deps,
    );
    assert.deepStrictEqual(retryResult, {
      success: true,
      status: "queued",
      taskId: "child-1",
    });
    assert.strictEqual(reopenStub.callCount, 2);
  });

  it("does not forward delivery when reopen exhausts the deadline budget", async () => {
    const deps = createDeps({
      hasPanel: sinon.stub().returns(false),
      reopenPanel: sinon
        .stub()
        .callsFake(
          () => new Promise<void>((resolve) => setTimeout(resolve, 35)),
        ),
      timeoutMs: 10,
    });

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "child-1",
          senderTaskId: "parent-1",
          message: "Late message",
        },
        deps,
      ),
      /Timed out reopening target task "child-1"/,
    );
    assert.strictEqual(deps.deliverToPanel.called, false);
  });

  it("wraps synchronous reopenPanel throws and clears reopeningPanels", async () => {
    const reopeningPanels = new Map<string, Promise<void>>();
    const deps = createDeps({
      reopeningPanels,
      hasPanel: sinon.stub().returns(false),
      reopenPanel: sinon.stub().throws(new Error("cwd missing")),
    });

    await assert.rejects(
      routeSendMessageToTask(
        {
          targetTaskId: "child-1",
          senderTaskId: "parent-1",
          message: "Reopen deleted worktree",
        },
        deps,
      ),
      /Failed to reopen target task "child-1": cwd missing/,
    );
    assert.strictEqual(reopeningPanels.size, 0);
  });
});

describe("openTaskWithOwnership", () => {
  it("persists spawnedBy before opening and aborts before openEditor if storage fails", async () => {
    const order: string[] = [];
    const openEditor = sinon.stub().callsFake(async () => {
      order.push("open");
    });
    const clearSpawnedBy = sinon.stub().resolves();

    await assert.rejects(
      openTaskWithOwnership(
        {
          type: "new-task",
          uid: "child-1",
          cwd: "/repo.worktree/child-1",
          spawnedByTaskId: "parent-1",
        },
        {
          setSpawnedBy: async () => {
            order.push("set");
            throw new Error("storage write failed");
          },
          clearSpawnedBy,
          openEditor,
        },
      ),
      /storage write failed/,
    );

    assert.deepStrictEqual(order, ["set"]);
    assert.strictEqual(openEditor.called, false);
    assert.strictEqual(clearSpawnedBy.called, false);
  });

  it("rolls back spawnedBy when openEditor fails after persisting ownership", async () => {
    const clearSpawnedBy = sinon.stub().resolves();
    await assert.rejects(
      openTaskWithOwnership(
        {
          type: "new-task",
          uid: "child-2",
          cwd: "/repo.worktree/child-2",
          spawnedByTaskId: "parent-1",
        },
        {
          setSpawnedBy: sinon.stub().resolves(true),
          clearSpawnedBy,
          openEditor: sinon.stub().rejects(new Error("editor failed")),
        },
      ),
      /editor failed/,
    );

    assert.strictEqual(clearSpawnedBy.calledOnce, true);
    assert.deepStrictEqual(clearSpawnedBy.firstCall.args, [
      "child-2",
      { parentTaskId: "parent-1", cwd: "/repo.worktree/child-2" },
    ]);
  });

  it("does not roll back prior ownership when a repeat open fails", async () => {
    const clearSpawnedBy = sinon.stub().resolves();
    await assert.rejects(
      openTaskWithOwnership(
        {
          type: "new-task",
          uid: "child-existing",
          cwd: "/repo",
          spawnedByTaskId: "parent-1",
        },
        {
          setSpawnedBy: sinon.stub().resolves(false),
          clearSpawnedBy,
          openEditor: sinon.stub().rejects(new Error("repeat open failed")),
        },
      ),
      /repeat open failed/,
    );

    assert.strictEqual(clearSpawnedBy.called, false);
  });
});

describe("bindPanelOwnershipHostApi", () => {
  it("binds sendMessageToTask and openTaskInPanel ownership to the host panel task UID", async () => {
    const openStub = sinon.stub().resolves();
    const sendStub = sinon.stub().resolves({
      success: true as const,
      status: "resumed" as const,
      taskId: "child-1",
    });

    const panelHost = bindPanelOwnershipHostApi(() => "panel-a", {
      openTaskInPanel: openStub,
      sendMessageToTask: sendStub,
    });

    // Spoofed senderTaskId rejected at the host boundary.
    const spoofed = await panelHost.sendMessageToTask({
      targetTaskId: "child-1",
      senderTaskId: "panel-b",
      message: "spoof",
    });
    assert.ok("error" in spoofed);
    assert.match(spoofed.error, /does not match the calling task panel/);
    assert.strictEqual(sendStub.called, false);

    // Matching sender succeeds with host-authoritative ID.
    const allowed = await panelHost.sendMessageToTask({
      targetTaskId: "child-1",
      senderTaskId: "panel-a",
      message: "legit",
    });
    assert.deepStrictEqual(allowed, {
      success: true,
      status: "resumed",
      taskId: "child-1",
    });
    assert.strictEqual(sendStub.firstCall.args[0].senderTaskId, "panel-a");

    // Spoofed spawnedByTaskId rejected on openTaskInPanel.
    await assert.rejects(
      panelHost.openTaskInPanel({
        type: "new-task",
        uid: "child-2",
        cwd: "/repo",
        spawnedByTaskId: "panel-b",
      }),
      /does not match the calling task panel/,
    );
    assert.strictEqual(openStub.called, false);

    // Non-task webviews (e.g. sidebar) cannot sendMessageToTask or claim spawnedByTaskId.
    const sidebarHost = bindPanelOwnershipHostApi(() => undefined, {
      openTaskInPanel: openStub,
      sendMessageToTask: sendStub,
    });
    const sidebarSend = await sidebarHost.sendMessageToTask({
      targetTaskId: "child-1",
      senderTaskId: "panel-a",
      message: "from sidebar",
    });
    assert.ok("error" in sidebarSend);
    assert.match(sidebarSend.error, /Only a task panel/);
    await assert.rejects(
      sidebarHost.openTaskInPanel({
        type: "new-task",
        uid: "child-3",
        cwd: "/repo",
        spawnedByTaskId: "panel-a",
      }),
      /Only a task panel/,
    );
  });
});

describe("deliverExternalMessageToPanel", () => {
  it("rejects with a closed-panel error (not TDZ ReferenceError) when onDisposed fires synchronously", async () => {
    const deliverStub = sinon.stub();
    await assert.rejects(
      deliverExternalMessageToPanel(
        "child-1",
        { taskId: "child-1", message: "Hello" },
        500,
        async () => ({
          waitForWebviewHost: async () => ({
            deliverExternalMessage: deliverStub,
          }),
          onDisposed: (cb: () => void) => {
            cb();
            return () => undefined;
          },
        }),
      ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.notStrictEqual(err.name, "ReferenceError");
        assert.match(err.message, /was closed while delivering the message/);
        return true;
      },
    );
    assert.strictEqual(deliverStub.called, false);
  });

  it("rejects without dispatching when host readiness consumes the entire deadline", async () => {
    const deliverStub = sinon.stub();
    await assert.rejects(
      deliverExternalMessageToPanel(
        "child-1",
        { taskId: "child-1", message: "Late" },
        15,
        async () => ({
          waitForWebviewHost: async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 30));
            return { deliverExternalMessage: deliverStub };
          },
          onDisposed: () => () => undefined,
        }),
      ),
      /Timed out delivering message/,
    );
    assert.strictEqual(deliverStub.called, false);
  });
});

describe("createPanelWaiterRegistry", () => {
  it("fails fast when reject ran before waitFor, and resets on clearError or resolve", async () => {
    const registry = createPanelWaiterRegistry<{ id: string }>();
    const uid = "failed-reopen-panel";
    registry.reject(uid, new Error("setupWebview boom"));

    await assert.rejects(
      registry.waitFor(uid, () => undefined, 5_000),
      /setupWebview boom/,
    );
    // Concurrent callers in a deduplicated reopen also fail fast.
    await assert.rejects(
      registry.waitFor(uid, () => undefined, 5_000),
      /setupWebview boom/,
    );

    // Next retry clears the cached error and resolves when the panel opens.
    registry.clearError(uid);
    const pending = registry.waitFor(uid, () => undefined, 5_000);
    registry.resolve(uid, { id: uid });
    assert.deepStrictEqual(await pending, { id: uid });
  });
});
