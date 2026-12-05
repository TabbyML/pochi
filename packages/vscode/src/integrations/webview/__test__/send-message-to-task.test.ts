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
});
