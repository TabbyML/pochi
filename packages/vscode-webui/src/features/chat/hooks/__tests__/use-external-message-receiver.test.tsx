// @vitest-environment jsdom
import type { PendingApproval } from "@/features/approval";
import type {
  DeliverExternalMessageParams,
  SendMessageToTaskResult,
} from "@getpochi/common/vscode-webui-bridge";
import type { Message, PendingInput, QueuedUserInput } from "@getpochi/livekit";
import { act, renderHook } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingInputController } from "../use-chat-submit";
import {
  type SteeredBatchState,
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
    return () => {
      if (mocks.registeredHandler === impl) {
        mocks.registeredHandler = null;
      }
    };
  }),
  autoApproveGuard: { current: "auto" as "auto" | "stop" | "manual" },
  isExecuting: false,
  completeToolCalls: [] as unknown[],
  isBatchActive: vi.fn(() => false),
  whenBatchIdle: vi.fn<() => Promise<void>>(async () => undefined),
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
  useToolCallLifeCycle: () => ({
    isExecuting: mocks.isExecuting,
    completeToolCalls: mocks.completeToolCalls,
  }),
  useBatchExecuteManager: () => ({
    interrupt: mocks.interruptBatch,
    isActive: mocks.isBatchActive,
    whenIdle: mocks.whenBatchIdle,
  }),
}));

function makePendingInputController(options?: {
  flushResults?: boolean[];
  queuedInputsLoad?: Promise<void>;
}): PendingInputController & {
  items: QueuedUserInput[];
  flushMock: ReturnType<typeof vi.fn>;
} {
  let seq = 0;
  const items: QueuedUserInput[] = [];
  const flushResults = [...(options?.flushResults ?? [])];
  const loadPromise = options?.queuedInputsLoad ?? Promise.resolve();
  const flushMock = vi.fn(() => {
    const allowed = flushResults.length > 0 ? flushResults.shift() : true;
    if (!allowed || items.length === 0) return false;
    items.length = 0;
    return true;
  });
  return {
    items,
    flushMock,
    whenQueuedUserInputsLoaded: () => loadPromise,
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
    isMcpConfigLoading: false,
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
    mocks.completeToolCalls = [];
    mocks.isBatchActive.mockReturnValue(false);
    mocks.whenBatchIdle.mockImplementation(async () => undefined);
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

  it("waits for queued input storage to load before queueing and flushes synchronously without racing ChatToolbar idle effect", async () => {
    let finishStorageLoad!: () => void;
    const queuedInputsLoad = new Promise<void>((resolve) => {
      finishStorageLoad = resolve;
    });
    const controller = makePendingInputController({ queuedInputsLoad });
    const sendPendingInput = vi.fn(
      (opts?: { automatic?: boolean; interrupted?: boolean }) =>
        controller.flushPendingInput(opts),
    );
    const initialProps = makeProps({
      taskStatus: "completed",
      pendingInputController: controller,
      sendPendingInput,
    });

    // Simulate ChatToolbar's idle effect running right after useExternalMessageReceiver.
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => {
        useExternalMessageReceiver(p);
        useEffect(() => {
          if (p.allowSendMessage && p.taskStatus === "completed") {
            p.sendPendingInput({ automatic: true });
          }
        }, [p]);
      },
      { initialProps },
    );

    const deliveryPromise = deliver({
      taskId: "spawned-1",
      message: "Resume after reload",
    });

    // Must not enqueue before persisted queued inputs finish loading.
    await Promise.resolve();
    expect(controller.items).toHaveLength(0);

    await act(async () => {
      finishStorageLoad();
      rerender({
        ...initialProps,
        pendingInput: { userInputs: [], notifications: [] },
      });
    });

    const result = await deliveryPromise;
    expect(result).toEqual({
      success: true,
      status: "resumed",
      taskId: "spawned-1",
    });
    expect(sendPendingInput).toHaveBeenCalledWith({ automatic: false });
    expect(controller.items).toHaveLength(0);
  });

  it("rejects on unmount while waiting for queued input storage instead of reporting queued", async () => {
    const queuedInputsLoad = new Promise<void>(() => undefined);
    const controller = makePendingInputController({ queuedInputsLoad });
    const props = makeProps({
      taskStatus: "failed",
      pendingInputController: controller,
    });
    const { unmount } = renderHook(() => useExternalMessageReceiver(props));

    const deliveryAssertion = expect(
      deliver({
        taskId: "spawned-1",
        message: "Closed while loading storage",
      }),
    ).rejects.toThrow(/unmounted before delivery completed/);

    await Promise.resolve();
    unmount();
    await deliveryAssertion;
    expect(controller.items).toHaveLength(0);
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
    // Message is not enqueued until the stream stops cleanly.
    expect(initialProps.controller.items).toHaveLength(0);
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

  it("steers a running tool batch and flushes as its own turn with after-interruption framing once running tools settle", async () => {
    mocks.isExecuting = true;
    mocks.interruptBatch.mockReturnValueOnce(true);
    const steeredBatchRef: { current: SteeredBatchState | undefined } = {
      current: undefined,
    };
    const pendingToolMessages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "Initial" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-readFile",
            toolCallId: "tc-1",
            state: "input-available",
            input: { path: "a.ts" },
          },
          {
            type: "tool-readFile",
            toolCallId: "tc-2",
            state: "input-available",
            input: { path: "b.ts" },
          },
        ],
      },
    ] as unknown as Message[];
    const initialProps = makeProps({
      allowSendMessage: false,
      taskStatus: "pending-tool",
      messages: pendingToolMessages,
      steeredBatchRef,
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const skippedResult = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Skip remaining tools",
        interrupt: true,
      }),
    );
    expect(skippedResult.status).toBe("interrupted");
    expect(mocks.interruptBatch).toHaveBeenCalledWith("spawned-1", "steered");
    expect(steeredBatchRef.current).toEqual({ skipped: true });
    expect(initialProps.sendPendingInput).not.toHaveBeenCalled();

    // Still waiting while tool outputs are not yet written back.
    mocks.isExecuting = false;
    await act(async () => {
      rerender({ ...initialProps, allowSendMessage: true });
    });
    expect(initialProps.sendPendingInput).not.toHaveBeenCalled();

    // Once all tool outputs settle, flush explicitly with interrupted: true.
    const completedToolMessages = [
      pendingToolMessages[0],
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-readFile",
            toolCallId: "tc-1",
            state: "output-available",
            input: { path: "a.ts" },
            output: { content: "ok" },
          },
          {
            type: "tool-readFile",
            toolCallId: "tc-2",
            state: "output-available",
            input: { path: "b.ts" },
            output: { error: "steered" },
          },
        ],
      },
    ] as unknown as Message[];
    await act(async () => {
      rerender({
        ...initialProps,
        allowSendMessage: true,
        messages: completedToolMessages,
      });
    });

    expect(steeredBatchRef.current).toBeUndefined();
    expect(initialProps.sendPendingInput).toHaveBeenCalledWith({
      automatic: false,
      interrupted: true,
    });
  });

  it("maps boundary batch interrupt to status queued and flushes as its own un-interrupted turn, while respecting user abort", async () => {
    mocks.isExecuting = true;
    mocks.interruptBatch.mockReturnValue(false);
    const steeredBatchRef: { current: SteeredBatchState | undefined } = {
      current: undefined,
    };
    const initialProps = makeProps({
      allowSendMessage: false,
      taskStatus: "pending-tool",
      steeredBatchRef,
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const boundaryResult = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Nothing left to skip",
        interrupt: true,
      }),
    );
    expect(boundaryResult.status).toBe("queued");
    expect(steeredBatchRef.current).toEqual({ skipped: false });

    // User clicks Stop before the running tool settles -> must not auto-flush.
    mocks.autoApproveGuard.current = "stop";
    mocks.isExecuting = false;
    await act(async () => {
      rerender({ ...initialProps, allowSendMessage: true });
    });
    expect(steeredBatchRef.current).toBeUndefined();
    expect(initialProps.sendPendingInput).not.toHaveBeenCalled();
  });

  it("restores autoApproveGuard when steering stop transitions into a running batch or times out", async () => {
    vi.useFakeTimers();
    try {
      mocks.autoApproveGuard.current = "auto";
      const initialProps = makeProps({
        isLoading: true,
        allowSendMessage: false,
      });
      const { rerender } = renderHook(
        (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
        { initialProps },
      );

      // Case 1: stop wait times out -> restores autoApproveGuard and leaves nothing queued.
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
      expect(mocks.autoApproveGuard.current).toBe("auto");
      expect(initialProps.controller.items).toHaveLength(0);

      // Case 2: batch starts during stop wait -> restores autoApproveGuard to "auto" and steers batch.
      mocks.interruptBatch.mockReturnValueOnce(true);
      const steeredBatchRef: { current: SteeredBatchState | undefined } = {
        current: undefined,
      };
      rerender({ ...initialProps, steeredBatchRef });

      const batchSteerPromise = deliver({
        taskId: "spawned-1",
        message: "Batch started mid-stop",
        interrupt: true,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.autoApproveGuard.current).toBe("stop");

      mocks.isExecuting = true;
      await act(async () => {
        rerender({
          ...initialProps,
          isLoading: false,
          allowSendMessage: false,
          steeredBatchRef,
        });
      });

      const result = await batchSteerPromise;
      expect(result.status).toBe("interrupted");
      expect(mocks.autoApproveGuard.current).toBe("auto");
      expect(steeredBatchRef.current).toEqual({ skipped: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes immediately on interrupt when an auto-approved tool call has not started yet", async () => {
    const props = makeProps({
      isLoading: false,
      isAboutToExecuteWithAutoApprove: true,
      allowSendMessage: false,
      taskStatus: "pending-tool",
    });
    renderHook(() => useExternalMessageReceiver(props));

    const result = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Cancel auto-approved tool before it runs",
        interrupt: true,
      }),
    );

    expect(result).toEqual({
      success: true,
      status: "interrupted",
      taskId: "spawned-1",
    });
    expect(props.stopChat).not.toHaveBeenCalled();
    expect(props.sendPendingInput).toHaveBeenCalledWith({
      automatic: false,
      interrupted: true,
    });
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

  it("retracts and rejects instead of returning false success when flush fails on a non-running task, and returns queued when chat is synchronously busy", async () => {
    const idleController = makePendingInputController({
      flushResults: [false],
    });
    const idleProps = makeProps({
      taskStatus: "failed",
      pendingInputController: idleController,
      sendPendingInput: vi.fn((opts) => idleController.flushPendingInput(opts)),
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps: idleProps },
    );

    await expect(
      deliver({
        taskId: "spawned-1",
        message: "Should not strand on failed task",
      }),
    ).rejects.toThrow(/Failed to deliver message/);
    expect(idleController.items).toHaveLength(0);

    const busyController = makePendingInputController({
      flushResults: [false],
    });
    rerender(
      makeProps({
        taskStatus: "completed",
        isLoading: false,
        isChatBusy: () => true,
        pendingInputController: busyController,
        sendPendingInput: vi.fn((opts) =>
          busyController.flushPendingInput(opts),
        ),
      }),
    );
    const queuedResult = await deliver({
      taskId: "spawned-1",
      message: "Ride synchronous in-flight turn",
    });
    expect(queuedResult.status).toBe("queued");
    expect(busyController.items).toHaveLength(1);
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

  it("waits for model and MCP config loading and rejects when no valid model is available", async () => {
    const initialProps = makeProps({
      isModelsLoading: true,
      isMcpConfigLoading: true,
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

    // Still waiting while MCP config override is loading.
    await act(async () => {
      rerender({
        ...initialProps,
        isModelsLoading: false,
        isMcpConfigLoading: true,
        isModelValid: false,
      });
    });

    await act(async () => {
      rerender({
        ...initialProps,
        isModelsLoading: false,
        isMcpConfigLoading: false,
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
    expect(initialProps.controller.items).toHaveLength(0);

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
    unmount();
    finishFirstStop?.();

    await Promise.all([firstAssertion, secondAssertion]);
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

    const result = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Skip the remaining commands.",
        interrupt: true,
      }),
    );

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

  it("wakes and flushes a steered batch when batchExecuteManager becomes idle after tool outputs already settled", async () => {
    let finishBatchIdle!: () => void;
    const idlePromise = new Promise<void>((resolve) => {
      finishBatchIdle = resolve;
    });
    mocks.isExecuting = false;
    mocks.isBatchActive.mockReturnValue(true);
    mocks.whenBatchIdle.mockReturnValue(idlePromise);
    mocks.interruptBatch.mockReturnValue(true);

    const steeredBatchRef: { current: SteeredBatchState | undefined } = {
      current: undefined,
    };
    const props = makeProps({
      allowSendMessage: false,
      taskStatus: "pending-tool",
      steeredBatchRef,
    });
    renderHook(() => useExternalMessageReceiver(props));

    const result = await act(async () =>
      deliver({
        taskId: "spawned-1",
        message: "Steer while batch active map still draining",
        interrupt: true,
      }),
    );
    expect(result.status).toBe("interrupted");
    expect(props.sendPendingInput).not.toHaveBeenCalled();

    // Flip non-reactive isActive(taskId) to false and resolve whenIdle without changing React props.
    mocks.isBatchActive.mockReturnValue(false);
    await act(async () => {
      finishBatchIdle();
      await idlePromise;
    });

    expect(steeredBatchRef.current).toBeUndefined();
    expect(props.sendPendingInput).toHaveBeenCalledWith({
      automatic: false,
      interrupted: true,
    });
  });

  it("restores autoApproveGuard when stopChat wait ends with a concurrent turn already streaming", async () => {
    const controller = makePendingInputController({ flushResults: [false] });
    const sendPendingInput = vi.fn((opts) =>
      controller.flushPendingInput(opts),
    );
    let busy = false;
    const initialProps = makeProps({
      isLoading: true,
      isChatBusy: () => busy,
      allowSendMessage: false,
      pendingInputController: controller,
      sendPendingInput,
    });
    const { rerender } = renderHook(
      (p: UseExternalMessageReceiverProps) => useExternalMessageReceiver(p),
      { initialProps },
    );

    const deliveryPromise = deliver({
      taskId: "spawned-1",
      message: "Steer interrupted by concurrent notification turn",
      interrupt: true,
    });
    await vi.waitFor(() =>
      expect(initialProps.stopChat).toHaveBeenCalledOnce(),
    );
    expect(mocks.autoApproveGuard.current).toBe("stop");

    busy = true;
    await act(async () => {
      rerender({
        ...initialProps,
        isLoading: false,
        allowSendMessage: true,
        taskStatus: "completed",
      });
    });

    const result = await deliveryPromise;
    expect(result.status).toBe("queued");
    expect(mocks.autoApproveGuard.current).toBe("auto");
  });
});
