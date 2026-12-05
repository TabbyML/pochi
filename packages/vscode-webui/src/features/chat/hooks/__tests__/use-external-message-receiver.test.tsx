// @vitest-environment jsdom
import type { PendingApproval } from "@/features/approval";
import type {
  DeliverExternalMessageParams,
  SendMessageToTaskResult,
} from "@getpochi/common/vscode-webui-bridge";
import type { Message, PendingInput, QueuedUserInput } from "@getpochi/livekit";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingInputController } from "../use-chat-submit";
import {
  type UseExternalMessageReceiverProps,
  useExternalMessageReceiver,
} from "../use-external-message-receiver";

type DeliverFn = (
  params: DeliverExternalMessageParams,
) => Promise<SendMessageToTaskResult>;

const mocks = vi.hoisted(() => ({
  registeredHandler: null as DeliverFn | null,
  setDeliverExternalMessage: vi.fn((impl: DeliverFn | null) => {
    mocks.registeredHandler = impl;
  }),
  autoApproveGuard: { current: "auto" as "auto" | "stop" | "manual" },
  isExecuting: false,
  isBatchActive: vi.fn(() => false),
  interruptBatch: vi.fn(() => false),
}));

async function deliver(
  params: DeliverExternalMessageParams,
): Promise<Extract<SendMessageToTaskResult, { success: true }>> {
  if (!mocks.registeredHandler) {
    throw new Error("Expected external message handler to be registered");
  }
  const result = await mocks.registeredHandler(params);
  if ("error" in result) {
    throw new Error(result.error);
  }
  return result;
}

vi.mock("@/lib/vscode", () => ({
  setDeliverExternalMessage: mocks.setDeliverExternalMessage,
}));

vi.mock("../../lib/chat-state", () => ({
  useAutoApproveGuard: () => mocks.autoApproveGuard,
  useToolCallLifeCycle: () => ({ isExecuting: mocks.isExecuting }),
  useBatchExecuteManager: () => ({
    interrupt: mocks.interruptBatch,
    isActive: mocks.isBatchActive,
  }),
}));

function makePendingInputController(options?: {
  flushResults?: boolean[];
}): PendingInputController & {
  items: QueuedUserInput[];
  flushMock: ReturnType<typeof vi.fn>;
} {
  let seq = 0;
  const items: QueuedUserInput[] = [];
  const flushResults = [...(options?.flushResults ?? [])];
  const flushMock = vi.fn(() => {
    const allowed = flushResults.length > 0 ? flushResults.shift() : true;
    if (!allowed || items.length === 0) return false;
    items.length = 0;
    return true;
  });
  return {
    items,
    flushMock,
    get pendingInput(): PendingInput {
      return { userInputs: [...items], notifications: [] };
    },
    queueUserInput: (input) => {
      const id = `q-${++seq}`;
      items.push({ ...input, id });
      return id;
    },
    removeUserInput: (id) => {
      const idx = items.findIndex((item) => item.id === id);
      if (idx < 0) return undefined;
      return items.splice(idx, 1)[0];
    },
    flushPendingInput: flushMock,
  };
}

function makeProps(overrides: Partial<UseExternalMessageReceiverProps> = {}) {
  const controller = makePendingInputController();
  const sendPendingInput = vi.fn(
    (opts?: { automatic?: boolean; interrupted?: boolean }) =>
      controller.flushPendingInput(opts),
  );
  const stopChat = vi.fn(async () => undefined);
  const base: UseExternalMessageReceiverProps = {
    taskId: "spawned-1",
    isSubTask: false,
    isLoading: false,
    isAboutToExecuteWithAutoApprove: false,
    allowSendMessage: true,
    isBlockingBusy: false,
    isModelsLoading: false,
    isModelValid: true,
    taskStatus: "completed",
    pendingApproval: undefined,
    messages: [
      { id: "u1", role: "user", parts: [{ type: "text", text: "Initial" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "Done" }] },
    ] as Message[],
    pendingInput: { userInputs: [], notifications: [] },
    pendingInputController: controller,
    stopChat,
    sendPendingInput,
    ...overrides,
  };
  return {
    ...base,
    controller,
    sendPendingInput: (overrides.sendPendingInput ??
      sendPendingInput) as typeof sendPendingInput,
    stopChat: (overrides.stopChat ?? stopChat) as typeof stopChat,
  };
}

describe("useExternalMessageReceiver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.registeredHandler = null;
    mocks.autoApproveGuard.current = "auto";
    mocks.isExecuting = false;
    mocks.isBatchActive.mockReturnValue(false);
    mocks.interruptBatch.mockReturnValue(false);
  });

  it("registers on mount for top-level tasks and unregisters on unmount", () => {
    const props = makeProps();
    const { unmount } = renderHook(() => useExternalMessageReceiver(props));

    expect(mocks.registeredHandler).toBeTypeOf("function");
    unmount();
    expect(mocks.registeredHandler).toBeNull();
  });

  it("does not register a handler for subtasks", () => {
    const props = makeProps({ isSubTask: true });
    renderHook(() => useExternalMessageReceiver(props));

    expect(mocks.setDeliverExternalMessage).not.toHaveBeenCalled();
    expect(mocks.registeredHandler).toBeNull();
  });

  it.each(["completed", "pending-input", "failed", undefined] as const)(
    "queues and immediately resumes an idle task in status %s",
    async (taskStatus) => {
      const props = makeProps({ taskStatus });
      renderHook(() => useExternalMessageReceiver(props));

      const result = await act(async () =>
        deliver({
          taskId: "spawned-1",
          message: "Please add edge-case tests.",
        }),
      );

      expect(result).toEqual({
        success: true,
        status: "resumed",
        taskId: "spawned-1",
      });
      expect(props.sendPendingInput).toHaveBeenCalledWith({ automatic: false });
      expect(props.controller.items).toHaveLength(0);
    },
  );

  it("retries flushing once queued user input storage finishes loading on a reopened tab", async () => {
    const controller = makePendingInputController({
      flushResults: [false, true],
    });
    const sendPendingInput = vi.fn(
      (opts?: { automatic?: boolean; interrupted?: boolean }) =>
        controller.flushPendingInput(opts),
    );
    const initialProps = makeProps({
      taskStatus: "failed",
      pendingInputController: controller,
      sendPendingInput,
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const deliveryPromise = deliver({
      taskId: "spawned-1",
      message: "Resume after reload",
    });

    await vi.waitFor(() => expect(sendPendingInput).toHaveBeenCalledTimes(1));

    await act(async () => {
      rerender({
        ...initialProps,
        pendingInput: {
          userInputs: [...controller.items],
          notifications: [],
        },
      });
    });

    const result = await deliveryPromise;
    expect(result).toEqual({
      success: true,
      status: "resumed",
      taskId: "spawned-1",
    });
    expect(sendPendingInput).toHaveBeenCalledTimes(2);
  });

  it("keeps message queued on a freshly spawned task awaiting its initial auto-start", async () => {
    const props = makeProps({
      taskStatus: "pending-model",
      messages: [
        {
          id: "u1",
          role: "user",
          parts: [{ type: "text", text: "Initial task prompt" }],
        },
      ] as Message[],
    });
    renderHook(() => useExternalMessageReceiver(props));

    const result = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Also check Windows paths.",
      }),
    );

    expect(result).toEqual({
      success: true,
      status: "queued",
      taskId: "spawned-1",
    });
    expect(props.sendPendingInput).not.toHaveBeenCalled();
    expect(props.controller.items).toHaveLength(1);
    expect(props.controller.items[0]?.parts).toEqual([
      { type: "text", text: "Also check Windows paths." },
    ]);
  });

  it("queues without stopping when streaming and interrupt is false", async () => {
    const props = makeProps({ isLoading: true, allowSendMessage: false });
    renderHook(() => useExternalMessageReceiver(props));

    const result = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Note for next step",
        interrupt: false,
      }),
    );

    expect(result).toEqual({
      success: true,
      status: "queued",
      taskId: "spawned-1",
    });
    expect(props.stopChat).not.toHaveBeenCalled();
    expect(props.sendPendingInput).not.toHaveBeenCalled();
    expect(props.controller.items).toHaveLength(1);
  });

  it("stops the stream, waits for ready, and flushes with interrupted: true when steering", async () => {
    const initialProps = makeProps({
      isLoading: true,
      allowSendMessage: false,
      taskStatus: "pending-model",
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const deliveryPromise = deliver({
      taskId: "spawned-1",
      message: "Switch to vitest instead.",
      interrupt: true,
    });

    await vi.waitFor(() =>
      expect(initialProps.stopChat).toHaveBeenCalledOnce(),
    );
    expect(mocks.autoApproveGuard.current).toBe("stop");
    expect(initialProps.sendPendingInput).not.toHaveBeenCalled();

    await act(async () => {
      rerender({
        ...initialProps,
        isLoading: false,
        allowSendMessage: true,
        taskStatus: "failed",
      });
    });

    const result = await deliveryPromise;
    expect(result).toEqual({
      success: true,
      status: "interrupted",
      taskId: "spawned-1",
    });
    expect(initialProps.sendPendingInput).toHaveBeenCalledWith({
      automatic: false,
      interrupted: true,
    });
  });

  it("delegates tool-batch steering to batchExecuteManager.interrupt and maps skipped vs boundary", async () => {
    mocks.isExecuting = true;
    mocks.interruptBatch.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const props = makeProps({ allowSendMessage: false });
    renderHook(() => useExternalMessageReceiver(props));

    const skippedResult = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Skip remaining tools",
        interrupt: true,
      }),
    );
    expect(skippedResult.status).toBe("interrupted");
    expect(mocks.interruptBatch).toHaveBeenCalledWith("spawned-1", "steered");

    const boundaryResult = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Nothing left to skip",
        interrupt: true,
      }),
    );
    expect(boundaryResult.status).toBe("queued");

    const queuedResult = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Wait politely",
        interrupt: false,
      }),
    );
    expect(queuedResult.status).toBe("queued");
    expect(mocks.interruptBatch).toHaveBeenCalledTimes(2);
    expect(props.stopChat).not.toHaveBeenCalled();
  });

  it("never auto-approves manual tool approval when interrupt is false, and cancels/flushes when interrupt is true", async () => {
    const manualApproval = {
      name: "executeCommand",
      tool: { toolCallId: "tc-1" },
    } as unknown as PendingApproval;
    const props = makeProps({
      pendingApproval: manualApproval,
      taskStatus: "pending-tool",
    });
    renderHook(() => useExternalMessageReceiver(props));

    const queued = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Hold on until user approves",
        interrupt: false,
      }),
    );
    expect(queued.status).toBe("queued");
    expect(props.sendPendingInput).not.toHaveBeenCalled();

    const interrupted = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Skip that command instead",
        interrupt: true,
      }),
    );
    expect(interrupted.status).toBe("interrupted");
    expect(props.sendPendingInput).toHaveBeenCalledWith({
      automatic: false,
      interrupted: true,
    });
  });

  it("resumes immediately when pendingApproval is a retry countdown", async () => {
    const retryApproval = {
      name: "retry",
      error: new Error("rate limit"),
      stopCountdown: vi.fn(),
    } as unknown as PendingApproval;
    const props = makeProps({
      pendingApproval: retryApproval,
      taskStatus: "failed",
    });
    renderHook(() => useExternalMessageReceiver(props));

    const result = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Try a narrower change",
      }),
    );

    expect(result.status).toBe("resumed");
    expect(props.sendPendingInput).toHaveBeenCalledWith({ automatic: false });
  });

  it("queues without interrupting when a blocking operation (e.g. compaction) is running", async () => {
    const props = makeProps({ isBlockingBusy: true, allowSendMessage: false });
    renderHook(() => useExternalMessageReceiver(props));

    const result = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "After compact",
        interrupt: true,
      }),
    );

    expect(result.status).toBe("queued");
    expect(props.stopChat).not.toHaveBeenCalled();
    expect(props.sendPendingInput).not.toHaveBeenCalled();
  });

  it("waits for model loading and rejects when no valid model is available", async () => {
    const initialProps = makeProps({
      isModelsLoading: true,
      isModelValid: false,
      allowSendMessage: false,
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const deliveryAssertion = expect(
      deliver({
        taskId: "spawned-1",
        message: "Hello",
      }),
    ).rejects.toThrow(
      'Target task "spawned-1" has no available model selected.',
    );

    await act(async () => {
      rerender({
        ...initialProps,
        isModelsLoading: false,
        isModelValid: false,
      });
    });

    await deliveryAssertion;
    expect(initialProps.controller.items).toHaveLength(0);
  });

  it("rejects taskId mismatch and empty message without queueing", async () => {
    const props = makeProps();
    renderHook(() => useExternalMessageReceiver(props));

    await expect(
      deliver({
        taskId: "other-task",
        message: "Wrong target",
      }),
    ).rejects.toThrow(/Target task mismatch/);

    await expect(
      deliver({
        taskId: "spawned-1",
        message: "   ",
      }),
    ).rejects.toThrow(/message is empty/);

    expect(props.controller.items).toHaveLength(0);
  });

  it("serializes concurrent steering deliveries and rejects waiters on unmount", async () => {
    let finishFirstStop!: () => void;
    const stopChat = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishFirstStop = resolve;
        }),
    );
    const initialProps = makeProps({
      isLoading: true,
      allowSendMessage: false,
      stopChat,
    });
    const { rerender, unmount } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const first = deliver({
      taskId: "spawned-1",
      message: "First steer",
      interrupt: true,
    });
    const second = deliver({
      taskId: "spawned-1",
      message: "Second follow-up",
      interrupt: false,
    });

    await vi.waitFor(() => expect(stopChat).toHaveBeenCalledOnce());
    // Second delivery must not enqueue until first completes.
    expect(initialProps.controller.items).toHaveLength(1);

    finishFirstStop();
    await act(async () => {
      rerender({
        ...initialProps,
        isLoading: false,
        allowSendMessage: true,
        taskStatus: "failed",
      });
    });

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.status).toBe("interrupted");
    expect(secondResult.status).toBe("resumed");

    // Verify unmount rejects an in-flight waiter promptly.
    const pendingStop = makeProps({
      isLoading: true,
      allowSendMessage: false,
    });
    rerender(pendingStop);
    const hanging = deliver({
      taskId: "spawned-1",
      message: "Aborted by close",
      interrupt: true,
    });
    await vi.waitFor(() => expect(pendingStop.stopChat).toHaveBeenCalledOnce());
    unmount();
    await expect(hanging).rejects.toThrow(
      /unmounted before delivery completed/,
    );
  });

  it("defers enqueueing while a freshly spawned task is committing its initial seed prompt", async () => {
    const initialProps = makeProps({
      isSeedInitializing: true,
      taskStatus: undefined,
      messages: [],
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const pending = deliver({
      taskId: "spawned-1",
      message: "Also check edge cases.",
    });

    // Must not enqueue or flush before the seed prompt is committed.
    expect(initialProps.controller.items).toHaveLength(0);
    expect(initialProps.sendPendingInput).not.toHaveBeenCalled();

    const seedMessage = {
      id: "seed-1",
      role: "user",
      parts: [{ type: "text", text: "Original spawn prompt" }],
    } as Message;

    await act(async () => {
      rerender({
        ...initialProps,
        isSeedInitializing: false,
        taskStatus: "pending-model",
        messages: [seedMessage],
      });
    });

    const result = await pending;
    expect(result).toEqual({
      success: true,
      status: "queued",
      taskId: "spawned-1",
    });
    expect(initialProps.sendPendingInput).not.toHaveBeenCalled();
    expect(initialProps.controller.items).toHaveLength(1);
  });

  it("rejects queued follow-up deliveries on unmount without enqueueing to a detached controller", async () => {
    let finishFirstStop: (() => void) | undefined;
    const stopChat = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishFirstStop = resolve;
        }),
    );
    const props = makeProps({
      isLoading: true,
      allowSendMessage: false,
      stopChat,
    });
    const { unmount } = renderHook(() => useExternalMessageReceiver(props));

    const firstAssertion = expect(
      deliver({
        taskId: "spawned-1",
        message: "First steer",
        interrupt: true,
      }),
    ).rejects.toThrow(/unmounted before delivery completed/);
    const secondAssertion = expect(
      deliver({
        taskId: "spawned-1",
        message: "Second queued behind first",
        interrupt: false,
      }),
    ).rejects.toThrow(/unmounted before delivery completed/);

    await vi.waitFor(() => expect(stopChat).toHaveBeenCalledOnce());
    expect(props.controller.items).toHaveLength(1);

    unmount();
    finishFirstStop?.();

    await Promise.all([firstAssertion, secondAssertion]);
    // First message was retracted on unmount; second was never enqueued.
    expect(props.controller.items).toHaveLength(0);
  });

  it("expires a queued delivery whose timeout elapses while waiting behind an earlier call", async () => {
    vi.useFakeTimers();
    try {
      let finishFirstStop: (() => void) | undefined;
      const stopChat = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishFirstStop = resolve;
          }),
      );
      const initialProps = makeProps({
        isLoading: true,
        allowSendMessage: false,
        stopChat,
      });
      const { rerender } = renderHook(
        (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
        { initialProps },
      );

      const first = deliver({
        taskId: "spawned-1",
        message: "First steer",
        interrupt: true,
        timeoutMs: 5_000,
      });
      const secondAssertion = expect(
        deliver({
          taskId: "spawned-1",
          message: "Short-lived follow-up",
          interrupt: false,
          timeoutMs: 50,
        }),
      ).rejects.toThrow(/Timed out delivering message/);

      await vi.advanceTimersByTimeAsync(100);
      finishFirstStop?.();
      await act(async () => {
        rerender({
          ...initialProps,
          isLoading: false,
          allowSendMessage: true,
          taskStatus: "completed",
        });
      });

      const firstResult = await first;
      expect(firstResult.status).toBe("interrupted");
      await secondAssertion;
      expect(initialProps.controller.items).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retracts unconsumed queued input when steering stop wait times out", async () => {
    vi.useFakeTimers();
    try {
      const props = makeProps({
        isLoading: true,
        allowSendMessage: false,
      });
      renderHook(() => useExternalMessageReceiver(props));

      const timedOutAssertion = expect(
        deliver({
          taskId: "spawned-1",
          message: "Steer that times out",
          interrupt: true,
          timeoutMs: 50,
        }),
      ).rejects.toThrow(/Timed out waiting for target task/);

      await vi.advanceTimersByTimeAsync(100);
      await timedOutAssertion;
      expect(props.controller.items).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("steers a synchronously active batch during the approval-to-execution transition instead of flushing", async () => {
    mocks.isExecuting = false;
    mocks.isBatchActive.mockReturnValue(true);
    mocks.interruptBatch.mockReturnValue(true);

    const runCommand = vi.fn();
    const composerDraft = "Keep this unsent draft intact.";
    const props = makeProps({
      pendingApproval: {
        name: "executeCommand",
        tool: {
          type: "tool-executeCommand",
          toolCallId: "cmd-1",
          state: "input-available",
          input: { command: "bun run test" },
        },
      } as unknown as PendingApproval,
    });
    renderHook(() => useExternalMessageReceiver(props));

    const result = await deliver({
      taskId: "spawned-1",
      message: "Skip the remaining commands.",
      interrupt: true,
    });

    expect(result).toEqual({
      success: true,
      status: "interrupted",
      taskId: "spawned-1",
    });
    expect(mocks.interruptBatch).toHaveBeenCalledWith("spawned-1", "steered");
    expect(props.sendPendingInput).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
    expect(composerDraft).toBe("Keep this unsent draft intact.");
  });

  it("cancels pending unapproved command on interrupt without running it or touching composer draft", async () => {
    const commandExecuted = vi.fn();
    const cancelledToolResults: Array<{ toolCallId: string; reason: string }> =
      [];
    const composerDraft = "Review auth checks after tests.";
    const controller = makePendingInputController();
    const sendPendingInput = vi.fn(
      (opts?: { automatic?: boolean; interrupted?: boolean }) => {
        if (opts?.interrupted) {
          cancelledToolResults.push({
            toolCallId: "cmd-pending",
            reason: "steered",
          });
        }
        return controller.flushPendingInput(opts);
      },
    );
    const props = makeProps({
      pendingInputController: controller,
      sendPendingInput,
      pendingApproval: {
        name: "executeCommand",
        tool: {
          type: "tool-executeCommand",
          toolCallId: "cmd-pending",
          state: "input-available",
          input: { command: "rm -rf build" },
        },
      } as unknown as PendingApproval,
    });
    renderHook(() => useExternalMessageReceiver(props));

    const queued = await deliver({
      taskId: "spawned-1",
      message: "Hold off until I confirm.",
      interrupt: false,
    });
    expect(queued.status).toBe("queued");
    expect(commandExecuted).not.toHaveBeenCalled();
    expect(cancelledToolResults).toHaveLength(0);
    expect(composerDraft).toBe("Review auth checks after tests.");

    const interrupted = await deliver({
      taskId: "spawned-1",
      message: "Skip building and inspect package.json instead.",
      interrupt: true,
    });
    expect(interrupted.status).toBe("interrupted");
    expect(commandExecuted).not.toHaveBeenCalled();
    expect(cancelledToolResults).toEqual([
      { toolCallId: "cmd-pending", reason: "steered" },
    ]);
    expect(composerDraft).toBe("Review auth checks after tests.");
  });

  it("rejects instead of reporting resumed if the user removes the queued message before storage loads", async () => {
    const controller = makePendingInputController({ flushResults: [false] });
    const initialProps = makeProps({
      pendingInputController: controller,
      pendingInput: controller.pendingInput,
      sendPendingInput: vi.fn((opts) => controller.flushPendingInput(opts)),
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const deliveryAssertion = expect(
      deliver({
        taskId: "spawned-1",
        message: "User will delete me",
      }),
    ).rejects.toThrow(/removed before delivery/);

    await vi.waitFor(() => expect(controller.items).toHaveLength(1));
    const queuedId = controller.items[0]?.id ?? "";
    expect(queuedId).not.toBe("");

    await act(async () => {
      controller.removeUserInput(queuedId);
      rerender({
        ...initialProps,
        pendingInput: controller.pendingInput,
      });
    });

    await deliveryAssertion;
  });

  it("does not spin when history hydrates while queued storage is still loading, and still detects removal afterward", async () => {
    const controller = makePendingInputController({
      flushResults: [false, false],
    });
    const sendPendingInput = vi.fn((opts) =>
      controller.flushPendingInput(opts),
    );
    const initialProps = makeProps({
      messages: [],
      pendingInputController: controller,
      pendingInput: controller.pendingInput,
      sendPendingInput,
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const deliveryAssertion = expect(
      deliver({
        taskId: "spawned-1",
        message: "Follow-up during hydration",
      }),
    ).rejects.toThrow(/removed before delivery/);

    await vi.waitFor(() => expect(sendPendingInput).toHaveBeenCalledTimes(1));

    const hydratedMessages = [
      { id: "m1", role: "user", parts: [{ type: "text", text: "Hi" }] },
      { id: "m2", role: "assistant", parts: [{ type: "text", text: "Hello" }] },
    ] as Message[];
    await act(async () => {
      rerender({
        ...initialProps,
        messages: hydratedMessages,
        pendingInput: controller.pendingInput,
      });
    });

    // Must retry once for the hydration update, never spin in a microtask loop.
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(sendPendingInput).toHaveBeenCalledTimes(2);

    const queuedId = controller.items[0]?.id ?? "";
    await act(async () => {
      controller.removeUserInput(queuedId);
      rerender({
        ...initialProps,
        messages: hydratedMessages,
        pendingInput: controller.pendingInput,
      });
    });

    await deliveryAssertion;
  });

  it("rejects with timeout instead of reporting queued when user removes the entry during a stop wait", async () => {
    vi.useFakeTimers();
    try {
      const controller = makePendingInputController();
      const props = makeProps({
        isLoading: true,
        allowSendMessage: false,
        pendingInputController: controller,
        pendingInput: controller.pendingInput,
      });
      renderHook(() => useExternalMessageReceiver(props));

      const timedOutAssertion = expect(
        deliver({
          taskId: "spawned-1",
          message: "Steer removed by user",
          interrupt: true,
          timeoutMs: 50,
        }),
      ).rejects.toThrow(/Timed out waiting for target task/);

      // Flush the delivery queue microtask under fake timers (avoid vi.waitFor polling).
      await Promise.resolve();
      await Promise.resolve();
      expect(controller.items).toHaveLength(1);
      const queuedId = controller.items[0]?.id ?? "";
      controller.removeUserInput(queuedId);

      await vi.advanceTimersByTimeAsync(100);
      await timedOutAssertion;
      expect(controller.items).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
