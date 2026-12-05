import * as assert from "node:assert";
import type { BackgroundJobNotification, BackgroundMonitorNotification } from "@getpochi/common";
import { describe, it } from "mocha";
import type * as vscode from "vscode";
import { TaskDataStore } from "../task-data-store";

describe("TaskDataStore queued user inputs", () => {
  it("persists queued user inputs per task across reloads", async () => {
    let persisted: Record<string, unknown> = {};
    let writes = 0;
    const context = { globalState: {
      get: () => persisted,
      update: async (_key: string, value: Record<string, unknown>) => {
        writes += 1;
        persisted = value;
      },
    } } as unknown as vscode.ExtensionContext;
    const store = new TaskDataStore(context);
    // Clearing a task that never queued anything does not write.
    await store.setQueuedUserInputs("task", []);
    assert.strictEqual(writes, 0);

    const inputs = [
      { id: "first", parts: [{ type: "text", text: "first" }], display: { raw: { text: "first" } } },
      { id: "second", parts: [{ type: "text", text: "second" }] },
    ];
    await store.setQueuedUserInputs("task", inputs);
    const reloaded = new TaskDataStore(context);
    assert.deepStrictEqual(reloaded.getQueuedUserInputs("task"), inputs);
    assert.deepStrictEqual(reloaded.getQueuedUserInputs("sibling"), []);

    await reloaded.setQueuedUserInputs("task", []);
    assert.deepStrictEqual(new TaskDataStore(context).getQueuedUserInputs("task"), []);
  });
});

describe("TaskDataStore legacy data", () => {
  it("drops the changed files that checkpoints used to track", async () => {
    const updatedAt = Date.now();
    let persisted: Record<string, unknown> = {
      task: { pinned: true, changedFiles: [{ filepath: "a.ts" }], updatedAt },
    };
    const context = { globalState: {
      get: () => persisted,
      update: async (_key: string, value: Record<string, unknown>) => {
        persisted = value;
      },
    } } as unknown as vscode.ExtensionContext;

    const store = new TaskDataStore(context);
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(store.state.value, { task: { pinned: true, updatedAt } });
    assert.deepStrictEqual(persisted, { task: { pinned: true, updatedAt } });
  });
});

describe("TaskDataStore background job notifications", () => {
  it("atomically snapshots accumulated output, persists retry snapshots, and isolates output arriving afterward", async () => {
    let persisted: Record<string, unknown> = {};
    const context = { globalState: {
      get: () => persisted,
      update: async (_key: string, value: Record<string, unknown>) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        persisted = value;
      },
    } } as unknown as vscode.ExtensionContext;
    const store = new TaskDataStore(context);
    await store.addBackgroundJobNotification("task", monitor("watch:0"));
    const [, snapshot] = await Promise.all([
      store.addBackgroundJobNotification("task", monitor("watch:1")),
      store.snapshotPendingBackgroundJobNotifications("task"),
      store.addBackgroundJobNotification("task", monitor("watch:2")),
    ]);
    assert.deepStrictEqual(snapshot, [monitor("watch:0"), monitor("watch:1")]);
    const reloaded = new TaskDataStore(context);
    assert.deepStrictEqual(await reloaded.snapshotPendingBackgroundJobNotifications("task"), snapshot);
    assert.deepStrictEqual(await reloaded.snapshotPendingBackgroundJobNotifications("sibling"), []);
    await Promise.all(snapshot.map((item) => reloaded.acknowledgeBackgroundJobNotification("task", item.notificationId)));
    assert.deepStrictEqual(new TaskDataStore(context).getBackgroundJobNotificationsSignal("task").value, [monitor("watch:2")]);
  });

  it("does not expose a snapshot until it is persisted and can retry a failed write", async () => {
    let persisted: Record<string, unknown> = {};
    let failNextWrite = false;
    const context = { globalState: {
      get: () => persisted,
      update: async (_key: string, value: Record<string, unknown>) => {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error("storage unavailable");
        }
        persisted = value;
      },
    } } as unknown as vscode.ExtensionContext;
    const store = new TaskDataStore(context);
    await store.addBackgroundJobNotification("task", monitor("watch:0"));
    await store.addBackgroundJobNotification("task", monitor("watch:1"));
    failNextWrite = true;
    await assert.rejects(store.snapshotPendingBackgroundJobNotifications("task"), /storage unavailable/);
    assert.deepStrictEqual(store.getBackgroundJobNotificationsSignal("task").value, [monitor("watch:0")]);
    const reloaded = new TaskDataStore(context);
    await reloaded.addBackgroundJobNotification("task", monitor("watch:2"));
    const snapshot = await reloaded.snapshotPendingBackgroundJobNotifications("task");
    assert.deepStrictEqual(snapshot, [monitor("watch:0"), { ...monitor("watch:1"), lines: ["watch:1", "watch:2"], omittedLines: 0 }]);
    assert.deepStrictEqual(await new TaskDataStore(context).snapshotPendingBackgroundJobNotifications("task"), snapshot);
    await Promise.all(snapshot.map((item) => reloaded.acknowledgeBackgroundJobNotification("task", item.notificationId)));
    assert.deepStrictEqual(await reloaded.snapshotPendingBackgroundJobNotifications("task"), []);
  });

  it("stores command and monitor notifications together across reloads and acknowledgements", async () => {
    let persisted: Record<string, unknown> = {};
    const context = { globalState: {
      get: () => persisted,
      update: async (_key: string, value: Record<string, unknown>) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        persisted = value;
      },
    } } as unknown as vscode.ExtensionContext;
    const store = new TaskDataStore(context);
    const head = monitor("watch:0");
    const command = notification("command");
    await Promise.all([
      store.addBackgroundJobNotification("task", head),
      store.addBackgroundJobNotification("task", command),
      store.addBackgroundJobNotification("task", monitor("watch:1")),
    ]);
    assert.deepStrictEqual(persisted, { task: {
      updatedAt: store.state.value.task.updatedAt,
      backgroundJobNotifications: [head, command, { ...monitor("watch:1"), buffered: true }],
    } });
    const reloaded = new TaskDataStore(context);
    assert.deepStrictEqual(reloaded.getBackgroundJobNotificationsSignal("task").value, [head, command]);
    // Neither an unpublished buffer nor another task can acknowledge this head.
    await reloaded.acknowledgeBackgroundJobNotification("task", "watch:1");
    await reloaded.acknowledgeBackgroundJobNotification("sibling", head.notificationId);
    assert.deepStrictEqual(reloaded.getBackgroundJobNotificationsSignal("task").value, [head, command]);
    await reloaded.acknowledgeBackgroundJobNotification("task", command.notificationId);
    assert.deepStrictEqual(reloaded.getBackgroundJobNotificationsSignal("task").value, [head]);
    await reloaded.acknowledgeBackgroundJobNotification("task", head.notificationId);
    assert.deepStrictEqual(new TaskDataStore(context).getBackgroundJobNotificationsSignal("task").value, [monitor("watch:1")]);
  });

  it("retains concurrent monitor events across reload and acknowledges only delivered IDs", async () => {
    let persisted: Record<string, unknown> = {};
    const context = {
      globalState: {
        get: () => persisted,
        update: async (_key: string, value: Record<string, unknown>) => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          persisted = value;
        },
      },
    } as unknown as vscode.ExtensionContext;
    const store = new TaskDataStore(context);
    const event = { kind: "monitor" as const,
      notificationId: "monitor:1",
      backgroundJobId: "bgjob-monitor-1",
      description: "watch",
      command: "watch",
      outputFile: "/tmp/watch.log",
      lines: ["first"],
    };
    await Promise.all([
      store.addBackgroundJobNotification("task-1", event),
      store.addBackgroundJobNotification("task-1", {
        ...event,
        notificationId: "monitor:2",
        lines: ["second"],
      }),
    ]);
    const reloaded = new TaskDataStore(context);
    assert.strictEqual(
      reloaded.getBackgroundJobNotificationsSignal("task-1").value.length,
      1,
    );
    assert.strictEqual(
      reloaded.getBackgroundJobNotificationsSignal("task-2").value.length,
      0,
    );
    await Promise.all([
      reloaded.acknowledgeBackgroundJobNotification("task-1", "monitor:1"),
      reloaded.addBackgroundJobNotification("task-1", {
        ...event,
        notificationId: "monitor:3",
      }),
    ]);
    const again = new TaskDataStore(context);
    assert.deepStrictEqual(
      again
        .getBackgroundJobNotificationsSignal("task-1")
        .value.map((item) => item.notificationId),
      ["monitor:2"],
    );
    await again.acknowledgeBackgroundJobNotification("task-1", "monitor:2");
    assert.deepStrictEqual(again.getBackgroundJobNotificationsSignal("task-1").value.map((item) => item.notificationId), ["monitor:3"]);
  });

  it("persists bounded monitor buffers and terminal state while the webview is absent", async () => {
    let persisted: Record<string, unknown> = {};
    const context = { globalState: {
      get: () => persisted,
      update: async (_key: string, value: Record<string, unknown>) => { persisted = value; },
    } } as unknown as vscode.ExtensionContext;
    const store = new TaskDataStore(context);
    const event = { kind: "monitor" as const,
      notificationId: "event-0", backgroundJobId: "bgjob-monitor-1", description: "CI",
      command: "watch", outputFile: "/tmp/watch.log", lines: ["line 0"],
    };
    await Promise.all(Array.from({ length: 200 }, (_, i) => store.addBackgroundJobNotification("task", {
      ...event, notificationId: `event-${i}`, lines: [`line ${i}`],
    })));
    assert.deepStrictEqual(store.getBackgroundJobNotificationsSignal("task").value, [event]);
    await store.addBackgroundJobNotification("task", {
      ...event, notificationId: "end", lines: [], ended: { reason: "done", status: "completed" },
    });
    const reloaded = new TaskDataStore(context);
    const visible = reloaded.getBackgroundJobNotificationsSignal("task").value.filter((notification) => notification.kind === "monitor");
    assert.strictEqual(visible.length, 2);
    assert.strictEqual(visible[1].lines.length, 50);
    assert.strictEqual(visible[1].omittedLines, 149);
    assert.strictEqual(visible[1].lines.at(-1), "line 199");
    assert.strictEqual(visible[1].ended?.status, "completed");
    await Promise.all(visible.map((item) => reloaded.acknowledgeBackgroundJobNotification("task", item.notificationId)));
    assert.deepStrictEqual(new TaskDataStore(context).getBackgroundJobNotificationsSignal("task").value, []);
  });

  it("does not lose notifications that finish concurrently", async () => {
    let persisted: Record<string, unknown> = {};
    const context = {
      globalState: {
        get: (_key: string, defaultValue: unknown) => persisted || defaultValue,
        update: async (_key: string, value: Record<string, unknown>) => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          persisted = value;
        },
      },
    } as unknown as vscode.ExtensionContext;
    const store = new TaskDataStore(context);

    await Promise.all([
      store.addBackgroundJobNotification("task-1", notification("job-1")),
      store.addBackgroundJobNotification("task-1", notification("job-2")),
    ]);

    assert.deepStrictEqual(
      store
        .getBackgroundJobNotificationsSignal("task-1")
        .value.map((item) => item.backgroundJobId),
      ["job-1", "job-2"],
    );
  });

  it("does not drop notifications or flags when pin/archive race with notification writes", async () => {
    let persisted: Record<string, unknown> = {};
    const context = {
      globalState: {
        get: (_key: string, defaultValue: unknown) => persisted || defaultValue,
        update: async (_key: string, value: Record<string, unknown>) => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          persisted = value;
        },
      },
    } as unknown as vscode.ExtensionContext;
    const store = new TaskDataStore(context);

    await Promise.all([
      store.addBackgroundJobNotification("task-1", notification("job-1")),
      store.setPinned({ "task-1": true }),
      store.addBackgroundJobNotification("task-1", notification("job-2")),
      store.setArchived({ "task-1": true, "task-2": true }),
    ]);

    const check = (reloaded: TaskDataStore) => {
      assert.deepStrictEqual(
        reloaded
          .getBackgroundJobNotificationsSignal("task-1")
          .value.map((item) => item.backgroundJobId),
        ["job-1", "job-2"],
      );
      assert.deepStrictEqual(reloaded.getPinnedSignal().value, { "task-1": true });
      assert.deepStrictEqual(reloaded.getArchivedSignal().value, {
        "task-1": true,
        "task-2": true,
      });
    };
    check(store);
    check(new TaskDataStore(context));
  });
});

describe("TaskDataStore spawnedBy ownership metadata", () => {
  it("persists spawnedBy per task across reloads and isolates sibling tasks", async () => {
    let persisted: Record<string, unknown> = {};
    const context = {
      globalState: {
        get: () => persisted,
        update: async (_key: string, value: Record<string, unknown>) => {
          persisted = value;
        },
      },
    } as unknown as vscode.ExtensionContext;

    const store = new TaskDataStore(context);
    assert.strictEqual(store.getSpawnedBy("child-1"), undefined);

    await store.setSpawnedBy("child-1", {
      parentTaskId: "parent-1",
      cwd: "/repo.worktree/child-1",
    });

    const reloaded = new TaskDataStore(context);
    assert.deepStrictEqual(reloaded.getSpawnedBy("child-1"), {
      parentTaskId: "parent-1",
      cwd: "/repo.worktree/child-1",
    });
    assert.strictEqual(reloaded.getSpawnedBy("other-task"), undefined);
  });

  it("refuses to reassign an existing spawnedBy owner and rolls back only matching metadata", async () => {
    let persisted: Record<string, unknown> = {};
    const context = {
      globalState: {
        get: () => persisted,
        update: async (_key: string, value: Record<string, unknown>) => {
          persisted = value;
        },
      },
    } as unknown as vscode.ExtensionContext;

    const store = new TaskDataStore(context);
    const original = { parentTaskId: "parent-1", cwd: "/repo" };
    assert.strictEqual(await store.setSpawnedBy("child-1", original), true);

    // Same metadata is idempotent and reports created=false.
    assert.strictEqual(
      await store.setSpawnedBy("child-1", { ...original }),
      false,
    );

    // Different parent or cwd is rejected.
    await assert.rejects(
      store.setSpawnedBy("child-1", { parentTaskId: "parent-2", cwd: "/repo" }),
      /already has a recorded parent task/,
    );
    assert.deepStrictEqual(store.getSpawnedBy("child-1"), original);

    // Existing ordinary task with persisted state cannot be adopted.
    await store.setPinned({ "ordinary-1": true });
    await assert.rejects(
      store.setSpawnedBy("ordinary-1", original),
      /already exists without parent ownership/,
    );
    assert.strictEqual(store.getSpawnedBy("ordinary-1"), undefined);

    // Mismatched expected metadata does not clear the owner.
    await store.clearSpawnedBy("child-1", {
      parentTaskId: "parent-2",
      cwd: "/repo",
    });
    assert.deepStrictEqual(store.getSpawnedBy("child-1"), original);

    // Matching rollback clears ownership cleanly and allows re-registering.
    await store.clearSpawnedBy("child-1", original);
    assert.strictEqual(store.getSpawnedBy("child-1"), undefined);
    assert.strictEqual(await store.setSpawnedBy("child-1", original), true);
  });
});

function notification(backgroundJobId: string): BackgroundJobNotification {
  return {
    kind: "command",
    notificationId: `${backgroundJobId}:terminal`,
    backgroundJobId,
    outputFile: `/tmp/${backgroundJobId}.log`,
    command: `run ${backgroundJobId}`,
    status: "completed",
    summary: `${backgroundJobId} completed`,
    exitCode: 0,
    finishedAt: 1,
  };
}

function monitor(notificationId: string): BackgroundMonitorNotification {
  return {
    kind: "monitor", notificationId, backgroundJobId: "watch", description: "CI",
    command: "watch", outputFile: "/tmp/watch.log", lines: [notificationId],
  };
}
