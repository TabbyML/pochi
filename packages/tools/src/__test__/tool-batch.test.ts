import { describe, expect, it } from "vitest";
import {
  BatchExecutionError,
  executeToolCalls,
  getToolCallCancelErrorMessage,
  isSafeToBatchToolCall,
  partitionToolCalls,
  runConcurrentBatch,
  type BatchedToolCall,
} from "../utils/tool-batch";

describe("BatchExecutionError", () => {
  it("has the correct name", () => {
    const err = new BatchExecutionError("msg", undefined);
    expect(err.name).toBe("BatchExecutionError");
  });

  it("stores message and cause", () => {
    const cause = new Error("underlying");
    const err = new BatchExecutionError("batch failed", cause);

    expect(err.message).toBe("batch failed");
    expect(err.cause).toBe(cause);
  });

  it("is instanceof Error", () => {
    expect(new BatchExecutionError("", null)).toBeInstanceOf(Error);
  });
});

describe("getToolCallCancelErrorMessage", () => {
  it("formats user abort cancellations", () => {
    expect(getToolCallCancelErrorMessage("user-abort")).toBe(
      "User aborted the tool call",
    );
  });

  it("formats previous tool failure cancellations", () => {
    expect(getToolCallCancelErrorMessage("previous-tool-call-failed")).toBe(
      "Tool call was cancelled because a previous tool call failed.",
    );
  });
});

describe("isSafeToBatchToolCall", () => {
  it("returns true for readonly tool (readFile)", () => {
    expect(isSafeToBatchToolCall("readFile", {})).toBe(true);
  });

  it("returns true for newTask", () => {
    expect(isSafeToBatchToolCall("newTask", { agentType: "default" })).toBe(
      true,
    );
  });

  it("returns true for background executeCommand", () => {
    expect(
      isSafeToBatchToolCall("executeCommand", {
        command: "npm run dev",
        background: true,
      }),
    ).toBe(true);
  });

  it("returns false for foreground stateful executeCommand", () => {
    expect(
      isSafeToBatchToolCall("executeCommand", {
        command: "npm run build",
      }),
    ).toBe(false);
  });

  it("returns false for writeToFile", () => {
    expect(isSafeToBatchToolCall("writeToFile", {})).toBe(false);
  });

  it("returns false for applyDiff", () => {
    expect(isSafeToBatchToolCall("applyDiff", {})).toBe(false);
  });
});

let _toolCallIdCounter = 0;
function item(toolName: string, input: unknown = {}): BatchedToolCall {
  return {
    toolCallId: `tc-${++_toolCallIdCounter}`,
    toolName,
    input,
    run: async () => ({ kind: "success" }),
    cancel: () => {},
  };
}

describe("partitionToolCalls", () => {
  it("returns empty array for empty input", () => {
    expect(partitionToolCalls([])).toEqual([]);
  });

  it("groups all consecutive concurrent-safe calls into one batch", () => {
    const items = [item("readFile"), item("listFiles"), item("globFiles")];
    const batches = partitionToolCalls(items);

    expect(batches).toHaveLength(1);
    expect(batches[0]?.isConcurrencySafe).toBe(true);
    expect(batches[0]?.items).toHaveLength(3);
  });

  it("puts each serial (stateful) call in its own batch", () => {
    const items = [item("writeToFile"), item("applyDiff")];
    const batches = partitionToolCalls(items);

    expect(batches).toHaveLength(2);
    expect(batches[0]?.isConcurrencySafe).toBe(false);
    expect(batches[0]?.items).toEqual([items[0]]);
    expect(batches[1]?.isConcurrencySafe).toBe(false);
    expect(batches[1]?.items).toEqual([items[1]]);
  });

  it("flushes the concurrent batch before a serial barrier", () => {
    const items = [
      item("readFile"),
      item("readFile"),
      item("writeToFile"),
    ];
    const batches = partitionToolCalls(items);

    expect(batches).toHaveLength(2);
    expect(batches[0]?.isConcurrencySafe).toBe(true);
    expect(batches[0]?.items).toHaveLength(2);
    expect(batches[1]?.isConcurrencySafe).toBe(false);
    expect(batches[1]?.items).toHaveLength(1);
  });

  it("starts a new concurrent batch after a serial barrier", () => {
    const items = [
      item("writeToFile"),
      item("readFile"),
      item("listFiles"),
    ];
    const batches = partitionToolCalls(items);

    expect(batches).toHaveLength(2);
    expect(batches[0]?.isConcurrencySafe).toBe(false);
    expect(batches[1]?.isConcurrencySafe).toBe(true);
    expect(batches[1]?.items).toHaveLength(2);
  });

  it("correctly sequences concurrent → serial → concurrent", () => {
    const items = [
      item("readFile"),
      item("writeToFile"),
      item("listFiles"),
    ];
    const batches = partitionToolCalls(items);

    expect(batches).toHaveLength(3);
    expect(batches[0]?.isConcurrencySafe).toBe(true);
    expect(batches[0]?.items).toHaveLength(1);
    expect(batches[1]?.isConcurrencySafe).toBe(false);
    expect(batches[1]?.items).toHaveLength(1);
    expect(batches[2]?.isConcurrencySafe).toBe(true);
    expect(batches[2]?.items).toHaveLength(1);
  });

  it("handles a single concurrent item", () => {
    const batches = partitionToolCalls([item("readFile")]);

    expect(batches).toHaveLength(1);
    expect(batches[0]?.isConcurrencySafe).toBe(true);
    expect(batches[0]?.items).toHaveLength(1);
  });

  it("handles a single serial item", () => {
    const batches = partitionToolCalls([item("writeToFile")]);

    expect(batches).toHaveLength(1);
    expect(batches[0]?.isConcurrencySafe).toBe(false);
    expect(batches[0]?.items).toHaveLength(1);
  });

  it("preserves item identity (same references, not copies)", () => {
    const a = item("readFile");
    const b = item("writeToFile");
    const batches = partitionToolCalls([a, b]);

    expect(batches[0]?.items[0]).toBe(a);
    expect(batches[1]?.items[0]).toBe(b);
  });
});

describe("executeToolCalls", () => {
  it("resolves without executing anything for empty items", async () => {
    await expect(executeToolCalls({ toolCalls: [] })).resolves.toBeUndefined();
  });

  it("executes a single serial item", async () => {
    const executed: string[] = [];
    const items = [
      {
        ...item("writeToFile"),
        run: async () => {
          executed.push("writeToFile");
          return { kind: "success" as const };
        },
      },
    ];

    await executeToolCalls({ toolCalls: items });

    expect(executed).toEqual(["writeToFile"]);
  });

  it("executes all concurrent items in a single batch", async () => {
    const executed: string[] = [];
    const items = [
      {
        ...item("readFile"),
        run: async () => {
          executed.push("readFile");
          return { kind: "success" as const };
        },
      },
      {
        ...item("listFiles"),
        run: async () => {
          executed.push("listFiles");
          return { kind: "success" as const };
        },
      },
      {
        ...item("globFiles"),
        run: async () => {
          executed.push("globFiles");
          return { kind: "success" as const };
        },
      },
    ];

    await executeToolCalls({ toolCalls: items });

    expect(executed).toHaveLength(3);
    expect(executed).toContain("readFile");
    expect(executed).toContain("listFiles");
    expect(executed).toContain("globFiles");
  });

  it("serial batch executes items sequentially (not overlapping)", async () => {
    const order: string[] = [];
    const log = (id: string) => async () => {
      order.push(`start:${id}`);
      await Promise.resolve(); // yield one microtask
      order.push(`end:${id}`);
      return { kind: "success" as const };
    };

    const items = [
      { ...item("writeToFile"), run: log("writeToFile") },
      { ...item("applyDiff"), run: log("applyDiff") },
    ];

    await executeToolCalls({ toolCalls: items });

    // serial means end of item-1 before start of item-2
    expect(order.indexOf("end:writeToFile")).toBeLessThan(
      order.indexOf("start:applyDiff"),
    );
  });

  it("throws BatchExecutionError when a serial item fails", async () => {
    const items = [
      {
        ...item("writeToFile"),
        run: async () => {
          throw new Error("item a failed");
        },
      },
      item("applyDiff"),
      item("writeToFile"),
    ];

    let caught: unknown;
    try {
      await executeToolCalls({ toolCalls: items });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(BatchExecutionError);
  });

  it("throws BatchExecutionError when serial item returns error kind", async () => {
    const items = [
      {
        ...item("writeToFile"),
        run: async () => ({
          kind: "error" as const,
          error: "tool returned error",
        }),
      },
      item("applyDiff"),
      item("writeToFile"),
    ];

    let caught: unknown;
    try {
      await executeToolCalls({ toolCalls: items });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(BatchExecutionError);
  });

  it("concurrent batch failure is isolated; subsequent serial items still execute", async () => {
    const executed: string[] = [];

    const items: BatchedToolCall[] = [
      {
        ...item("readFile"),
        run: async () => {
          throw new Error("first tool call failed");
        },
      },
      {
        ...item("listFiles"),
        run: async () => {
          executed.push("listFiles");
          return { kind: "success" as const };
        },
      },
      {
        ...item("globFiles"),
        run: async () => {
          executed.push("globFiles");
          return { kind: "success" as const };
        },
      },
      {
        ...item("writeToFile"),
        run: async () => {
          executed.push("writeToFile");
          return { kind: "success" as const };
        },
      },
      {
        ...item("applyDiff"),
        run: async () => {
          executed.push("applyDiff");
          return { kind: "success" as const };
        },
      },
    ];

    await executeToolCalls({ toolCalls: items });

    // concurrent-batch failure is swallowed; the two serial items still run
    expect(executed).toContain("listFiles");
    expect(executed).toContain("globFiles");
    expect(executed).toContain("writeToFile");
    expect(executed).toContain("applyDiff");
    expect(executed).not.toContain("readFile");
  });

  it("runs all concurrent items and checks total execution count", async () => {
    let executeCount = 0;

    const runWithDelay = async () => {
      executeCount++;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      return { kind: "success" as const };
    };

    const items = [
      { ...item("readFile"), run: runWithDelay },
      { ...item("listFiles"), run: runWithDelay },
      { ...item("globFiles"), run: runWithDelay },
      { ...item("readFile"), run: runWithDelay },
      { ...item("listFiles"), run: runWithDelay },
      { ...item("globFiles"), run: runWithDelay },
    ];

    await executeToolCalls({ toolCalls: items });

    expect(executeCount).toBe(6);
  });
});

describe("runConcurrentBatch", () => {
  it("runs all items concurrently", async () => {
    const executed: string[] = [];
    const items: BatchedToolCall[] = [
      {
        ...item("readFile"),
        run: async () => {
          executed.push("a");
          return { kind: "success" };
        },
      },
      {
        ...item("listFiles"),
        run: async () => {
          executed.push("b");
          return { kind: "success" };
        },
      },
    ];

    await runConcurrentBatch(items, { concurrencyLimit: 4 });

    expect(executed).toHaveLength(2);
    expect(executed).toContain("a");
    expect(executed).toContain("b");
  });

  it("respects concurrencyLimit", async () => {
    let concurrent = 0;
    let maxConcurrent = 0;

    const makeItem = () => ({
      ...item("readFile"),
      run: async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        concurrent--;
        return { kind: "success" as const };
      },
    });

    const items = Array.from({ length: 6 }, makeItem);
    await runConcurrentBatch(items, { concurrencyLimit: 2 });

    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });
});

describe("ToolCallQueue.interrupt", () => {
  it("lets the running call finish and skips the calls that have not started", async () => {
    const { ToolCallQueue } = await import("../utils/tool-batch");
    const queue = new ToolCallQueue();
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      queue.enqueue({
        toolCallId: "write-a",
        toolName: "writeToFile",
        input: {},
        run: async () => {
          resolve();
          await new Promise<void>((done) => {
            release = done;
          });
          return { kind: "success" };
        },
        cancel: () => {
          throw new Error("a running call must not be cancelled");
        },
      });
    });
    const cancelled: string[] = [];
    let ranB = false;
    queue.enqueue({
      toolCallId: "write-b",
      toolName: "writeToFile",
      input: {},
      run: async () => {
        ranB = true;
        return { kind: "success" };
      },
      cancel: (reason) => {
        cancelled.push(reason);
      },
    });

    const running = queue.start();
    await started;
    expect(queue.interrupt("steered")).toBe(true);
    release();
    await running;

    expect(ranB).toBe(false);
    expect(cancelled).toEqual(["steered"]);
    expect(getToolCallCancelErrorMessage("steered")).toBe(
      "Tool call was skipped because a new instruction interrupted this step.",
    );
  });

  it("stops launching queued items within a concurrent batch beyond the concurrency limit", async () => {
    const { MaxToolCallConcurrency } = await import("../constants");
    const { ToolCallQueue } = await import("../utils/tool-batch");
    const queue = new ToolCallQueue();
    const total = MaxToolCallConcurrency + 1;
    const resolvers: Array<() => void> = [];
    const startedIds: string[] = [];
    const cancelledIds: Array<{ id: string; reason: string }> = [];

    for (let i = 0; i < total; i++) {
      const id = `read-${i}`;
      queue.enqueue({
        toolCallId: id,
        toolName: "readFile",
        input: { path: `file-${i}.ts` },
        run: async () => {
          startedIds.push(id);
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          return { kind: "success" };
        },
        cancel: (reason) => {
          cancelledIds.push({ id, reason });
        },
      });
    }

    const running = queue.start();
    // All `MaxToolCallConcurrency` worker slots start synchronously.
    expect(startedIds).toHaveLength(MaxToolCallConcurrency);

    expect(queue.interrupt("steered")).toBe(true);
    for (const resolve of resolvers) {
      resolve();
    }
    await running;

    expect(startedIds).toHaveLength(MaxToolCallConcurrency);
    expect(startedIds).not.toContain(`read-${MaxToolCallConcurrency}`);
    expect(cancelledIds).toEqual([
      { id: `read-${MaxToolCallConcurrency}`, reason: "steered" },
    ]);
  });
});

describe("ToolCallQueue.interrupt with nothing left to skip", () => {
  it("reports that no tool call is skipped", async () => {
    const { ToolCallQueue } = await import("../utils/tool-batch");
    const queue = new ToolCallQueue();
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      queue.enqueue({
        toolCallId: "test",
        toolName: "executeCommand",
        input: { command: "bun run test" },
        run: async () => {
          resolve();
          await new Promise<void>((done) => {
            release = done;
          });
          return { kind: "success" };
        },
        cancel: () => {},
      });
    });
    const running = queue.start();
    await started;
    expect(queue.interrupt("steered")).toBe(false);
    release();
    await running;
    expect(queue.interrupt("steered")).toBe(false);
  });
});
