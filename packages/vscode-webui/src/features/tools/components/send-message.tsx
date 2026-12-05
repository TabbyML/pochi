import {
  TaskReferenceBadge,
  useTaskReference,
} from "@/components/message/task-reference-badge";
import { Badge } from "@/components/ui/badge";
import { BackgroundTaskButton } from "@/features/chat";
import { useBackgroundTaskState } from "@/lib/hooks/use-background-task-state";
import { getToolPartError } from "@/lib/tool-call-error";
import { useDefaultStore } from "@/lib/use-default-store";
import { cn } from "@/lib/utils";
import { getSubAgentTaskId } from "@getpochi/common";
import { catalog } from "@getpochi/livekit";
import type { SendMessageStatus } from "@getpochi/tools";
import { useTranslation } from "react-i18next";
import { useBackgroundSubagentStatus } from "./new-task/background-status-icon";
import { StatusIcon } from "./status-icon";
import { ExpandableToolContainer } from "./tool-container";
import type { ToolProps } from "./types";

const TopLevelTaskBadgeLabel = "Task";

export const SendMessageTool: React.FC<ToolProps<"sendMessage">> = ({
  tool,
  isExecuting,
}) => {
  const { t } = useTranslation();
  const store = useDefaultStore();
  const input = tool.input;
  const targetId = input?.taskId;
  const resolvedTaskId = targetId
    ? (getSubAgentTaskId(targetId) ?? targetId)
    : "";
  const localTask = store.useQuery(
    catalog.queries.makeTaskQuery(resolvedTaskId),
  );
  const { task: referencedTask } = useTaskReference(resolvedTaskId);
  const isTopLevelTarget =
    !!resolvedTaskId &&
    !localTask &&
    referencedTask !== undefined &&
    !referencedTask.parentId;

  const error = getToolPartError(tool);
  const status: SendMessageStatus | undefined =
    tool.state === "output-available" && !error
      ? tool.output?.status
      : undefined;
  const interrupt = input?.interrupt === true;

  const label = isTopLevelTarget
    ? error
      ? t("toolInvocation.sendMessageToTaskFailed")
      : status === "queued"
        ? t("toolInvocation.sentMessageToTaskQueued")
        : status === "interrupted"
          ? t("toolInvocation.sentMessageToTaskInterrupted")
          : status === "resumed"
            ? t("toolInvocation.sentMessageToTaskResumed")
            : isExecuting
              ? t("toolInvocation.sendingMessageToTask")
              : interrupt
                ? t("toolInvocation.sendMessageToTaskInterrupt")
                : t("toolInvocation.sendMessageToTask")
    : error
      ? t("toolInvocation.sendMessageToSubagentFailed")
      : status === "queued"
        ? t("toolInvocation.sentMessageToSubagentQueued")
        : status === "interrupted"
          ? t("toolInvocation.sentMessageToSubagentInterrupted")
          : status === "resumed"
            ? t("toolInvocation.sentMessageToSubagentResumed")
            : isExecuting
              ? t("toolInvocation.sendingMessageToSubagent")
              : interrupt
                ? t("toolInvocation.sendMessageToSubagentInterrupt")
                : t("toolInvocation.sendMessageToSubagent");

  const title = (
    <>
      <StatusIcon isExecuting={isExecuting} tool={tool} />
      <span className="ml-2">{label}</span>
    </>
  );

  return (
    <ExpandableToolContainer
      title={title}
      detail={
        targetId || input?.message ? (
          <div
            className="flex flex-col gap-1.5 rounded-md border px-2 py-1.5"
            aria-label="subagent-message"
          >
            {targetId && (
              <MessageTarget
                targetId={targetId}
                taskId={resolvedTaskId}
                localTaskTitle={localTask?.title}
                hasLocalTask={localTask !== undefined}
                isTopLevelTarget={isTopLevelTarget}
              />
            )}
            {input?.message && (
              <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words border-l-2 pl-2 text-sm">
                {input.message}
              </div>
            )}
          </div>
        ) : null
      }
    />
  );
};

/** The subagent or spawned top-level task a message goes to. */
function MessageTarget({
  targetId,
  taskId,
  localTaskTitle,
  hasLocalTask,
  isTopLevelTarget,
}: {
  targetId: string;
  taskId: string;
  localTaskTitle: string | null | undefined;
  hasLocalTask: boolean;
  isTopLevelTarget: boolean;
}) {
  const { t } = useTranslation();
  const { backgroundTaskState } = useBackgroundTaskState(taskId);
  const status = useBackgroundSubagentStatus(taskId);

  if (isTopLevelTarget) {
    return (
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <Badge
          variant="secondary"
          className="inline-flex h-5 shrink-0 py-0 align-top"
        >
          {TopLevelTaskBadgeLabel}
        </Badge>
        <TaskReferenceBadge
          id={taskId}
          variant="plain"
          className="min-w-0 flex-1 truncate text-muted-foreground"
        />
      </div>
    );
  }

  // Not a known subagent or top-level task, e.g. an id the model got wrong.
  if (!hasLocalTask) {
    return (
      <code className="truncate bg-transparent p-0 font-mono text-muted-foreground text-xs">
        {targetId}
      </code>
    );
  }

  const agentType = backgroundTaskState?.agentType || "Subagent";
  const title = localTaskTitle || t("backgroundTasks.untitled");
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm">
      <Badge
        variant="secondary"
        className="inline-flex h-5 shrink-0 py-0 align-top"
      >
        <BackgroundTaskButton taskId={taskId}>{agentType}</BackgroundTaskButton>
      </Badge>
      <span
        className="min-w-0 flex-1 truncate text-muted-foreground"
        title={title}
      >
        {title}
      </span>
      {status && (
        <span
          className={cn(
            "shrink-0 text-xs",
            status === "failed" || status === "stopped"
              ? "text-error"
              : "text-muted-foreground",
          )}
        >
          {t(`backgroundTasks.${status}`)}
        </span>
      )}
    </div>
  );
}
