// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SendMessageTool } from "../send-message";
import { ToolCallLite } from "../tool-call-lite";
import type { ToolProps } from "../types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/components/message/task-reference-badge", () => ({
  TaskReferenceBadge: ({ id }: { id: string }) => (
    <span data-testid="task-reference-badge">
      {mocks.referencedTask?.title ?? id}
    </span>
  ),
  useTaskReference: () => ({
    task: mocks.referencedTask,
    displayTitle: mocks.referencedTask?.title ?? "",
  }),
}));

vi.mock("../status-icon", () => ({
  StatusIcon: () => <span data-testid="status-icon" />,
}));

vi.mock("@/features/chat", () => ({
  BackgroundTaskButton: ({ children }: { children: React.ReactNode }) => (
    <button type="button">{children}</button>
  ),
}));

vi.mock("@/lib/use-default-store", () => ({
  useDefaultStore: () => ({
    useQuery: () =>
      mocks.knownTask
        ? { id: "child", title: "Audit the API docs" }
        : undefined,
  }),
}));

vi.mock("@/lib/hooks/use-background-task-state", () => ({
  useBackgroundTaskState: () => ({
    backgroundTaskState: { agentType: "explore" },
  }),
}));

vi.mock("../new-task/background-status-icon", () => ({
  useBackgroundSubagentStatus: () => mocks.subagentStatus,
}));

const mocks = vi.hoisted(() => ({
  knownTask: true,
  subagentStatus: "running" as string | undefined,
  referencedTask: undefined as
    | { id: string; title: string; cwd: string; parentId?: string | null }
    | undefined,
}));

type Tool = ToolProps<"sendMessage">["tool"];

const input = {
  taskId: "child",
  message: "Also check the image alt texts.\nList each one.",
};

function renderTool(tool: Tool, isExecuting = false) {
  return render(
    <SendMessageTool tool={tool} isExecuting={isExecuting} isLoading={false} />,
  );
}

describe("SendMessageTool", () => {
  it("shows the target subagent and the full message before it is sent", () => {
    renderTool({
      type: "tool-sendMessage",
      toolCallId: "call",
      state: "input-available",
      input,
    });

    expect(
      screen.getByText("toolInvocation.sendMessageToSubagent"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "explore" })).toBeTruthy();
    expect(screen.getByText("Audit the API docs")).toBeTruthy();
    expect(screen.getByText("backgroundTasks.running")).toBeTruthy();
    expect(screen.getByLabelText("subagent-message").textContent).toContain(
      "Also check the image alt texts.\nList each one.",
    );
    expect(screen.queryByText("child")).toBeNull();
  });

  it("labels an interrupt before and after it happens", () => {
    const { rerender } = renderTool({
      type: "tool-sendMessage",
      toolCallId: "call",
      state: "input-available",
      input: { ...input, interrupt: true },
    });
    expect(
      screen.getByText("toolInvocation.sendMessageToSubagentInterrupt"),
    ).toBeTruthy();

    rerender(
      <SendMessageTool
        isExecuting={false}
        isLoading={false}
        tool={{
          type: "tool-sendMessage",
          toolCallId: "call",
          state: "output-available",
          input: { ...input, interrupt: true },
          output: {
            success: true,
            status: "interrupted",
            taskId: input.taskId,
          },
        }}
      />,
    );
    expect(
      screen.getByText("toolInvocation.sentMessageToSubagentInterrupted"),
    ).toBeTruthy();
  });

  it("does not claim an interrupt when there was nothing to interrupt", () => {
    renderTool({
      type: "tool-sendMessage",
      toolCallId: "call",
      state: "output-available",
      input: { ...input, interrupt: true },
      output: {
        success: true,
        status: "queued",
        taskId: input.taskId,
      },
    });
    expect(
      screen.getByText("toolInvocation.sentMessageToSubagentQueued"),
    ).toBeTruthy();
  });

  it.each([
    ["resumed", "toolInvocation.sentMessageToSubagentResumed"],
    ["queued", "toolInvocation.sentMessageToSubagentQueued"],
  ] as const)("labels a %s delivery", (status, label) => {
    renderTool({
      type: "tool-sendMessage",
      toolCallId: "call",
      state: "output-available",
      input,
      output: { success: true, status, taskId: input.taskId },
    });
    expect(screen.getByText(label)).toBeTruthy();
  });

  it("labels a running and a failed call", () => {
    const { rerender } = renderTool(
      {
        type: "tool-sendMessage",
        toolCallId: "call",
        state: "input-available",
        input,
      },
      true,
    );
    expect(
      screen.getByText("toolInvocation.sendingMessageToSubagent"),
    ).toBeTruthy();

    rerender(
      <SendMessageTool
        isExecuting={false}
        isLoading={false}
        tool={{
          type: "tool-sendMessage",
          toolCallId: "call",
          state: "output-available",
          input,
          // @ts-expect-error tool errors are reported in the output
          output: { error: 'Background subagent with ID "x" not found.' },
        }}
      />,
    );
    expect(
      screen.getByText("toolInvocation.sendMessageToSubagentFailed"),
    ).toBeTruthy();
  });

  it("falls back to the job id for a subagent it does not know", () => {
    mocks.knownTask = false;
    mocks.subagentStatus = undefined;
    try {
      renderTool({
        type: "tool-sendMessage",
        toolCallId: "call",
        state: "input-available",
        input,
      });
      expect(screen.getByText("child")).toBeTruthy();
      expect(screen.queryByRole("button")).toBeNull();
    } finally {
      mocks.knownTask = true;
      mocks.subagentStatus = "running";
    }
  });

  it("has a short label in compact task lists", () => {
    render(
      <ToolCallLite
        showStatusIcon={false}
        tools={[
          {
            type: "tool-sendMessage",
            toolCallId: "call",
            state: "input-available",
            input,
          },
        ]}
      />,
    );
    expect(
      screen.getByText("toolInvocation.sendingMessageToSubagent"),
    ).toBeTruthy();
  });

  it("renders a Task badge, TaskReferenceBadge, and task labels for a spawned top-level task", () => {
    mocks.knownTask = false;
    mocks.subagentStatus = undefined;
    mocks.referencedTask = {
      id: "spawned-task-1",
      title: "Migrate auth middleware",
      cwd: "/repo.worktree/auth",
    };
    try {
      const { rerender } = renderTool({
        type: "tool-sendMessage",
        toolCallId: "call-top",
        state: "input-available",
        input: {
          taskId: "spawned-task-1",
          message: "Use bearer tokens for internal routes.",
        },
      });
      expect(screen.getByText("toolInvocation.sendMessageToTask")).toBeTruthy();
      expect(screen.getByText("Task")).toBeTruthy();
      expect(screen.getByTestId("task-reference-badge").textContent).toBe(
        "Migrate auth middleware",
      );

      rerender(
        <SendMessageTool
          isExecuting={false}
          isLoading={false}
          tool={{
            type: "tool-sendMessage",
            toolCallId: "call-top",
            state: "output-available",
            input: {
              taskId: "spawned-task-1",
              message: "Use bearer tokens for internal routes.",
              interrupt: true,
            },
            output: {
              success: true,
              status: "interrupted",
              taskId: "spawned-task-1",
            },
          }}
        />,
      );
      expect(
        screen.getByText("toolInvocation.sentMessageToTaskInterrupted"),
      ).toBeTruthy();

      rerender(
        <SendMessageTool
          isExecuting={false}
          isLoading={false}
          tool={{
            type: "tool-sendMessage",
            toolCallId: "call-top",
            state: "output-available",
            input: {
              taskId: "spawned-task-1",
              message: "Resume work.",
            },
            output: {
              success: true,
              status: "resumed",
              taskId: "spawned-task-1",
            },
          }}
        />,
      );
      expect(
        screen.getByText("toolInvocation.sentMessageToTaskResumed"),
      ).toBeTruthy();

      render(
        <ToolCallLite
          showStatusIcon={false}
          tools={[
            {
              type: "tool-sendMessage",
              toolCallId: "call-top-lite",
              state: "input-available",
              input: {
                taskId: "spawned-task-1",
                message: "Resume work.",
              },
            },
          ]}
        />,
      );
      expect(
        screen.getByText("toolInvocation.sendingMessageToTask"),
      ).toBeTruthy();
    } finally {
      mocks.knownTask = true;
      mocks.subagentStatus = "running";
      mocks.referencedTask = undefined;
    }
  });

  it("keeps subagent labels when history reference belongs to a subtask with parentId", () => {
    mocks.knownTask = false;
    mocks.subagentStatus = undefined;
    mocks.referencedTask = {
      id: "subtask-in-history",
      title: "Inspect logs",
      cwd: "/repo",
      parentId: "root-task-1",
    };
    try {
      render(
        <ToolCallLite
          showStatusIcon={false}
          tools={[
            {
              type: "tool-sendMessage",
              toolCallId: "call-sub-lite",
              state: "input-available",
              input: {
                taskId: "subtask-in-history",
                message: "Check stderr too.",
              },
            },
          ]}
        />,
      );
      expect(
        screen.getByText("toolInvocation.sendingMessageToSubagent"),
      ).toBeTruthy();
    } finally {
      mocks.knownTask = true;
      mocks.subagentStatus = "running";
      mocks.referencedTask = undefined;
    }
  });
});
