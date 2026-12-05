import {
  acknowledgeBackgroundJobNotification,
  enqueueBackgroundJobNotification,
  getLogger,
  getPendingBackgroundJobNotifications,
  snapshotPendingBackgroundJobNotifications,
} from "@getpochi/common";
import type {
  AutoMemoryTaskState,
  BackgroundJobNotification,
  BackgroundJobNotificationQueueEntry,
  BackgroundTaskState,
  ContextWindowUsage,
  TaskMemoryState,
} from "@getpochi/common";
import type {
  McpConfigOverride,
  QueuedUserInputRecord,
  SpawnedTaskMetadata,
} from "@getpochi/common/vscode-webui-bridge";
import { computed, signal } from "@preact/signals-core";
import * as runExclusive from "run-exclusive";
import { inject, injectable, singleton } from "tsyringe";
import type * as vscode from "vscode";

type TaskStateData = {
  mcpConfigOverride?: McpConfigOverride;
  archived?: boolean;
  pinned?: boolean;
  contextWindowUsage?: ContextWindowUsage;
  taskMemoryState?: TaskMemoryState;
  autoMemoryState?: AutoMemoryTaskState;
  backgroundTaskState?: BackgroundTaskState;
  backgroundJobNotifications?: BackgroundJobNotificationQueueEntry[];
  queuedUserInputs?: QueuedUserInputRecord[];
  spawnedBy?: SpawnedTaskMetadata;
  // unix timestamp in milliseconds
  updatedAt: number;
};

type TaskStatePatch = Partial<Omit<TaskStateData, "updatedAt">>;

const logger = getLogger("TaskDataStore");

// 36 days in milliseconds
const StaleDataThresholdMs = 36 * 24 * 60 * 60 * 1000;

@injectable()
@singleton()
export class TaskDataStore {
  private readonly storageKey = "task-state";

  state = signal<Record<string, TaskStateData>>({});

  /** Serializes all task state writes. */
  private writeGroup = runExclusive.createGroupRef();

  constructor(
    @inject("vscode.ExtensionContext")
    private readonly context: vscode.ExtensionContext,
  ) {
    this.loadAndCleanupState();
  }

  private async loadAndCleanupState(): Promise<void> {
    const storedState = this.context.globalState.get<
      Record<string, TaskStateData>
    >(this.storageKey, {});

    const now = Date.now();
    const cutoff = now - StaleDataThresholdMs;

    const validState: Record<string, TaskStateData> = {};
    let hasStaleData = false;

    for (const [taskId, storedTaskData] of Object.entries(storedState)) {
      // Drop the changed files that checkpoints used to track.
      const { changedFiles, ...taskData } = storedTaskData as TaskStateData & {
        changedFiles?: unknown;
      };
      if (changedFiles !== undefined) {
        hasStaleData = true;
      }
      // Handle legacy data without updatedAt by treating it as current
      const updatedAt = taskData.updatedAt ?? now;
      if (updatedAt > cutoff) {
        validState[taskId] = { ...taskData, updatedAt };
      } else {
        logger.debug(
          `Removing stale task data: ${taskId}, last updated at: ${new Date(updatedAt).toISOString()}`,
        );
        hasStaleData = true;
      }
    }

    this.state.value = validState;

    if (hasStaleData) {
      await this.context.globalState.update(this.storageKey, validState);
    }
  }

  private getTaskState(taskId: string): TaskStateData | undefined {
    return this.state.value[taskId];
  }

  /**
   * The only write path. Patches are computed from the latest state inside the
   * lock, so concurrent writers never overwrite each other's changes.
   * Returning undefined skips the write.
   */
  private updateTasks = runExclusive.build(
    this.writeGroup,
    async (
      getPatches: (
        state: Record<string, TaskStateData>,
      ) => Record<string, TaskStatePatch> | undefined,
    ): Promise<void> => {
      const patches = getPatches(this.state.value);
      if (!patches) return;
      const now = Date.now();
      const newState = { ...this.state.value };
      for (const [taskId, patch] of Object.entries(patches)) {
        newState[taskId] = { ...newState[taskId], ...patch, updatedAt: now };
      }
      await this.context.globalState.update(this.storageKey, newState);
      this.state.value = newState;
    },
  );

  private saveTaskState(taskId: string, patch: TaskStatePatch) {
    return this.updateTasks(() => ({ [taskId]: patch }));
  }

  getMcpConfigOverride(taskId: string): McpConfigOverride | undefined {
    return this.getTaskState(taskId)?.mcpConfigOverride;
  }

  async addBackgroundJobNotification(
    taskId: string,
    notification: BackgroundJobNotification,
  ): Promise<void> {
    await this.updateTasks((state) => {
      const notifications = state[taskId]?.backgroundJobNotifications ?? [];
      if (
        notifications.some(
          (item) => item.notificationId === notification.notificationId,
        )
      ) {
        return;
      }
      return {
        [taskId]: {
          backgroundJobNotifications: enqueueBackgroundJobNotification(
            notifications,
            notification,
          ),
        },
      };
    });
  }

  async snapshotPendingBackgroundJobNotifications(taskId: string) {
    let notifications: BackgroundJobNotification[] = [];
    await this.updateTasks((state) => {
      const queue = state[taskId]?.backgroundJobNotifications ?? [];
      const snapshot = snapshotPendingBackgroundJobNotifications(queue);
      notifications = snapshot.notifications;
      if (snapshot.queue.every((item, index) => item === queue[index])) return;
      return { [taskId]: { backgroundJobNotifications: snapshot.queue } };
    });
    return notifications;
  }

  async acknowledgeBackgroundJobNotification(
    taskId: string,
    notificationId: string,
  ): Promise<void> {
    await this.updateTasks((state) => ({
      [taskId]: {
        backgroundJobNotifications: acknowledgeBackgroundJobNotification(
          state[taskId]?.backgroundJobNotifications ?? [],
          notificationId,
        ),
      },
    }));
  }

  getBackgroundJobNotificationsSignal(taskId: string) {
    return computed(() =>
      getPendingBackgroundJobNotifications(
        this.state.value[taskId]?.backgroundJobNotifications ?? [],
      ),
    );
  }

  getQueuedUserInputs(taskId: string): QueuedUserInputRecord[] {
    return this.getTaskState(taskId)?.queuedUserInputs ?? [];
  }

  async setQueuedUserInputs(
    taskId: string,
    inputs: QueuedUserInputRecord[],
  ): Promise<void> {
    await this.updateTasks((state) => {
      // Skip writing an empty queue for a task that never had one.
      if (inputs.length === 0 && !state[taskId]?.queuedUserInputs?.length) {
        return;
      }
      return {
        [taskId]: { queuedUserInputs: inputs.length > 0 ? inputs : undefined },
      };
    });
  }

  async setMcpConfigOverride(
    taskId: string,
    mcpConfigOverride: McpConfigOverride,
  ): Promise<McpConfigOverride> {
    logger.debug(
      `setMcpConfigOverride for task ${taskId}: ${JSON.stringify(mcpConfigOverride)}`,
    );
    await this.saveTaskState(taskId, { mcpConfigOverride });
    return mcpConfigOverride;
  }

  /**
   * Get a computed signal for a specific task's mcpConfigOverride.
   * Used for ThreadSignal serialization.
   */
  getMcpConfigOverrideSignal(taskId: string) {
    // Ensure task is loaded
    this.getTaskState(taskId);
    return computed(() => this.state.value[taskId]?.mcpConfigOverride);
  }

  async setArchived(updates: Record<string, boolean>): Promise<void> {
    await this.updateTasks(() =>
      Object.fromEntries(
        Object.entries(updates).map(([taskId, archived]) => [
          taskId,
          { archived },
        ]),
      ),
    );
  }

  /**
   * Get a computed signal for all tasks' archived states.

   * Returns a Record<taskId, archived> for all tasks.
   * Used for ThreadSignal serialization.
   */
  getArchivedSignal() {
    return computed(() => {
      const result: Record<string, boolean> = {};
      for (const [taskId, taskData] of Object.entries(this.state.value)) {
        if (taskData.archived !== undefined) {
          result[taskId] = taskData.archived;
        }
      }
      return result;
    });
  }

  async setPinned(updates: Record<string, boolean>): Promise<void> {
    await this.updateTasks(() =>
      Object.fromEntries(
        Object.entries(updates).map(([taskId, pinned]) => [taskId, { pinned }]),
      ),
    );
  }

  /**
   * Get a computed signal for all tasks' pinned states.
   *
   * Returns a Record<taskId, pinned> for all tasks.
   * Used for ThreadSignal serialization.
   */
  getPinnedSignal() {
    return computed(() => {
      const result: Record<string, boolean> = {};
      for (const [taskId, taskData] of Object.entries(this.state.value)) {
        if (taskData.pinned !== undefined) {
          result[taskId] = taskData.pinned;
        }
      }
      return result;
    });
  }

  async setContextWindowUsage(
    taskId: string,
    contextWindowUsage: ContextWindowUsage,
  ): Promise<void> {
    await this.saveTaskState(taskId, { contextWindowUsage });
  }

  /**
   * Get a computed signal for a specific task's contextWindowUsage.
   * Used for ThreadSignal serialization.
   */
  getContextWindowUsageSignal(taskId: string) {
    return computed(() => this.state.value[taskId]?.contextWindowUsage);
  }

  getTaskMemoryState(taskId: string): TaskMemoryState | undefined {
    return this.getTaskState(taskId)?.taskMemoryState;
  }

  async setTaskMemoryState(
    taskId: string,
    taskMemoryState: TaskMemoryState,
  ): Promise<void> {
    await this.saveTaskState(taskId, { taskMemoryState });
  }

  getTaskMemoryStateSignal(taskId: string) {
    return computed(() => this.state.value[taskId]?.taskMemoryState);
  }

  getAutoMemoryState(taskId: string): AutoMemoryTaskState | undefined {
    return this.getTaskState(taskId)?.autoMemoryState;
  }

  async setAutoMemoryState(
    taskId: string,
    autoMemoryState: AutoMemoryTaskState,
  ): Promise<void> {
    await this.saveTaskState(taskId, { autoMemoryState });
  }

  getAutoMemoryStateSignal(taskId: string) {
    return computed(() => this.state.value[taskId]?.autoMemoryState);
  }

  getBackgroundTaskState(taskId: string): BackgroundTaskState | undefined {
    return this.getTaskState(taskId)?.backgroundTaskState;
  }

  async setBackgroundTaskState(
    taskId: string,
    backgroundTaskState: BackgroundTaskState,
  ): Promise<void> {
    await this.saveTaskState(taskId, { backgroundTaskState });
  }

  getBackgroundTaskStateSignal(taskId: string) {
    return computed(() => this.state.value[taskId]?.backgroundTaskState);
  }

  getSpawnedBy(taskId: string): SpawnedTaskMetadata | undefined {
    return this.getTaskState(taskId)?.spawnedBy;
  }

  async setSpawnedBy(
    taskId: string,
    spawnedBy: SpawnedTaskMetadata,
  ): Promise<boolean> {
    let created = false;
    await this.updateTasks((state) => {
      const existingState = state[taskId];
      const existing = existingState?.spawnedBy;
      if (existing) {
        if (
          existing.parentTaskId === spawnedBy.parentTaskId &&
          existing.cwd === spawnedBy.cwd
        ) {
          return undefined;
        }
        throw new Error(`Task "${taskId}" already has a recorded parent task.`);
      }
      if (existingState) {
        const hasOtherData = Object.entries(existingState).some(
          ([key, value]) => key !== "updatedAt" && value !== undefined,
        );
        if (hasOtherData) {
          throw new Error(
            `Task "${taskId}" already exists without parent ownership.`,
          );
        }
      }
      created = true;
      return { [taskId]: { spawnedBy } };
    });
    return created;
  }

  async clearSpawnedBy(
    taskId: string,
    expected?: SpawnedTaskMetadata,
  ): Promise<void> {
    await this.updateTasks((state) => {
      const existing = state[taskId]?.spawnedBy;
      if (!existing) {
        return undefined;
      }
      if (
        expected &&
        (existing.parentTaskId !== expected.parentTaskId ||
          existing.cwd !== expected.cwd)
      ) {
        return undefined;
      }
      return { [taskId]: { spawnedBy: undefined } };
    });
  }
}
