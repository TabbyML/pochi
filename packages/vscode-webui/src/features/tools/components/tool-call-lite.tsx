import { useTaskReference } from "@/components/message/task-reference-badge";
import { cn } from "@/lib/utils";
import { getSubAgentTaskId, isTopLevelTaskSpawn } from "@getpochi/common";
import {
  formatPochiFileDisplayPath,
  parseTaskTranscriptFilePath,
} from "@getpochi/common/pochi-file-system";
import { getStaticToolName } from "ai";
import type { TFunction } from "i18next";
import { Loader2, Pause } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { UIToolName, UIToolPart } from "./types";

interface Props {
  tools: UIToolPart[] | undefined;
  requiresApproval?: boolean;
  showCommandDetails?: boolean;
  showStatusIcon?: boolean;
  className?: string;
}

export function ToolCallLite({
  tools,
  requiresApproval,
  showCommandDetails,
  showStatusIcon = true,
  className,
}: Props) {
  const { t } = useTranslation();

  if (!tools?.length) {
    return null;
  }

  const tool = tools[0];
  let detail: ReactNode = null;

  switch (tool.type) {
    case "tool-readFile":
    case "tool-writeToFile":
    case "tool-applyDiff":
    case "tool-multiApplyDiff":
    case "tool-createReview":
      detail = (
        <LabelAndFilePathView
          tool={tool}
          label={getLabelFromTool(tool.type, t)}
        />
      );
      break;
    case "tool-executeCommand":
      detail = (
        <ExecuteCommandTool
          tool={tool}
          showCommandDetails={showCommandDetails}
        />
      );
      break;
    case "tool-startBackgroundJob":
    case "tool-readBackgroundJobOutput":
      detail = null;
      break;
    case "tool-killBackgroundJob":
      detail = <KillBackgroundJobTool />;
      break;
    case "tool-sendMessage":
      detail = <SendMessageLiteTool tool={tool} />;
      break;
    case "tool-startMonitor":
      detail = <StartMonitorLiteTool tool={tool} />;
      break;
    case "tool-searchFiles":
      detail = <SearchFilesTool tool={tool} />;
      break;
    case "tool-listFiles":
      detail = <ListFilesTool tool={tool} />;
      break;
    case "tool-globFiles":
      detail = <GlobFilesTool tool={tool} />;
      break;
    case "tool-editNotebook":
      detail = <EditNotebookTool tool={tool} />;
      break;
    case "tool-newTask":
      detail = <NewTaskTool tool={tool} />;
      break;
    case "tool-askFollowupQuestion":
      detail = null;
      break;
    case "tool-attemptCompletion":
      detail = (
        <span className="ml-2">{t("toolInvocation.taskCompleted")}</span>
      );
      break;
    default:
      detail = <McpTool tool={tool} />;
      break;
  }

  if (requiresApproval) {
    detail = (
      <span className="ml-2">{t("tasksPage.taskStatus.requiresApproval")}</span>
    );
  }

  return detail ? (
    <div
      className={cn(
        "flex w-full min-w-0 flex-nowrap items-center overflow-hidden whitespace-nowrap",
        className,
      )}
    >
      {!showStatusIcon ? null : requiresApproval ? (
        <Pause className="size-3.5 shrink-0" />
      ) : (
        <Loader2 className="size-3.5 shrink-0 animate-spin" />
      )}
      <div className="flex min-w-0 flex-1 flex-nowrap items-center overflow-hidden truncate">
        {detail}
      </div>
      {!requiresApproval && tools.length > 1 && (
        <span className="shrink-0">
          {t("toolInvocation.moreTools", { count: tools.length - 1 })}
        </span>
      )}
    </div>
  ) : null;
}

function getLabelFromTool(type: UIToolPart["type"], t: TFunction): string {
  switch (type) {
    case "tool-readFile":
      return t("toolInvocation.reading") as string;
    case "tool-writeToFile":
      return t("toolInvocation.writing") as string;
    case "tool-applyDiff":
      return t("toolInvocation.applyingDiffTo") as string;
    case "tool-multiApplyDiff":
      return t("toolInvocation.applyingDiffsTo") as string;
    case "tool-createReview":
      return t("toolInvocation.addingReviewComment") as string;
    default:
      return "";
  }
}

interface LabelAndFilePathViewProps<T extends UIToolName> {
  tool: UIToolPart<T>;
  label: string;
}

interface ToolCallLiteViewProps<T extends UIToolName> {
  tool: UIToolPart<T>;
  showCommandDetails?: boolean;
}

const LabelAndFilePathView = ({
  tool,
  label,
}: LabelAndFilePathViewProps<
  "readFile" | "applyDiff" | "writeToFile" | "multiApplyDiff" | "createReview"
>) => {
  const { path } = tool.input || {};
  const taskTranscript =
    tool.type === "tool-readFile" && path
      ? parseTaskTranscriptFilePath(path)
      : undefined;

  return (
    <>
      <span className="ml-2" />
      <span className="truncate whitespace-nowrap">{label}</span>
      {path &&
        (taskTranscript ? (
          <TaskTranscriptText className="ml-1" taskId={taskTranscript.taskId} />
        ) : (
          <FilePathText className="ml-1" path={path} />
        ))}
    </>
  );
};

/** A task transcript shown as the task title instead of the stored file path. */
const TaskTranscriptText = ({
  taskId,
  className,
}: { taskId: string; className?: string }) => {
  const { displayTitle } = useTaskReference(taskId);
  return (
    <HighlightedText className={className}>{displayTitle}</HighlightedText>
  );
};

const ExecuteCommandTool = ({
  tool,
  showCommandDetails,
}: ToolCallLiteViewProps<"executeCommand">) => {
  const { t } = useTranslation();

  const { cwd, command, background } = tool.input || {};
  const cwdNode = cwd ? (
    <span>
      {" "}
      {t("toolInvocation.in")} <HighlightedText>{cwd}</HighlightedText>
    </span>
  ) : null;

  const text = background
    ? t("toolInvocation.backgroundExecuting")
    : t("toolInvocation.executingCommand");
  return (
    <>
      <span className="ml-2">
        {text}
        {cwdNode}
        {showCommandDetails ? ` ${command}` : ""}
      </span>
    </>
  );
};

const KillBackgroundJobTool = () => {
  const { t } = useTranslation();
  return (
    <span className="ml-2">{t("toolInvocation.stoppingBackgroundJob")}</span>
  );
};

const StartMonitorLiteTool = ({
  tool,
}: ToolCallLiteViewProps<"startMonitor">) => {
  const { t } = useTranslation();
  const { description } = tool.input || {};
  return (
    <span className="ml-2 truncate">
      {t("toolInvocation.monitoring")}{" "}
      <HighlightedText>{description}</HighlightedText>
    </span>
  );
};

const SearchFilesTool = ({ tool }: ToolCallLiteViewProps<"searchFiles">) => {
  const { t } = useTranslation();
  const { path, regex, filePattern } = tool.input || {};

  const searchCondition = (
    <>
      <HighlightedText>{regex}</HighlightedText> {t("toolInvocation.in")}{" "}
      <HighlightedText>
        {path ? formatLitePathDisplay(path) : path}
      </HighlightedText>
      {filePattern && (
        <>
          {" "}
          {t("toolInvocation.matching")}{" "}
          <HighlightedText>{filePattern}</HighlightedText>
        </>
      )}
    </>
  );

  return (
    <>
      <span className="ml-2" />
      <span>
        {t("toolInvocation.searchingFor")} {searchCondition}
      </span>
    </>
  );
};

const ListFilesTool = ({ tool }: ToolCallLiteViewProps<"listFiles">) => {
  const { t } = useTranslation();
  const { path } = tool.input || {};

  return (
    <>
      <span className="ml-2" />
      {t("toolInvocation.reading")}
      <FilePathText className="ml-1" path={path ?? ""} />
    </>
  );
};

const GlobFilesTool = ({ tool }: ToolCallLiteViewProps<"globFiles">) => {
  const { t } = useTranslation();
  const { path, globPattern } = tool.input || {};

  const searchCondition = (
    <>
      {t("toolInvocation.in")}{" "}
      <HighlightedText>
        {path ? formatLitePathDisplay(path) : path}
      </HighlightedText>
      {globPattern && (
        <>
          {t("toolInvocation.for")}{" "}
          <HighlightedText>{globPattern}</HighlightedText>
        </>
      )}
    </>
  );

  return (
    <>
      <span className="ml-2" />
      <span>
        {t("toolInvocation.searching")} {searchCondition}
      </span>
    </>
  );
};

const EditNotebookTool = ({ tool }: ToolCallLiteViewProps<"editNotebook">) => {
  const { t } = useTranslation();
  const { path, cellId } = tool.input || {};

  // Parse cellId to determine if it's an index or actual ID
  const cellIndex = Number.parseInt(cellId || "", 10);
  const cellLabel = !Number.isNaN(cellIndex)
    ? `Cell ${cellIndex + 1}`
    : `Cell ID: ${cellId}`;

  return (
    <>
      <span className="ml-2" />
      {t("toolInvocation.editing")}
      {path && (
        <>
          <FilePathText className="ml-1" path={path} />
          <span className="ml-1 text-muted-foreground">({cellLabel})</span>
        </>
      )}
    </>
  );
};

const NewTaskTool = ({ tool }: ToolCallLiteViewProps<"newTask">) => {
  const description = tool.input?.description ?? "";

  const agentType = tool.input?.agentType;
  const toolTitle =
    agentType?.trim() || (isTopLevelTaskSpawn(tool.input) ? "Task" : "Subtask");

  return (
    <div>
      <span className={cn("flex items-center gap-2")}>
        <div>
          <span className="ml-2 font-semibold italic">{toolTitle}</span>
          <span className="ml-2">{description}</span>
        </div>
      </span>
    </div>
  );
};

// biome-ignore lint/suspicious/noExplicitAny: MCP matches any.
const McpTool = ({ tool }: ToolCallLiteViewProps<any>) => {
  const { t } = useTranslation();
  const toolName = getStaticToolName(tool);

  return (
    <>
      <span className="ml-2">
        {t("toolInvocation.calling")}
        <HighlightedText>{toolName}</HighlightedText>
      </span>
    </>
  );
};

function SendMessageLiteTool({
  tool,
}: {
  tool: Extract<UIToolPart, { type: "tool-sendMessage" }>;
}) {
  const { t } = useTranslation();
  const targetId = tool.input?.taskId ?? "";
  const isPrefixedSubagent =
    targetId !== "" && getSubAgentTaskId(targetId) !== undefined;
  const { task: referencedTask } = useTaskReference(
    isPrefixedSubagent ? "" : targetId,
  );
  const label =
    !isPrefixedSubagent &&
    referencedTask !== undefined &&
    !referencedTask.parentId
      ? t("toolInvocation.sendingMessageToTask")
      : t("toolInvocation.sendingMessageToSubagent");
  return <span className="ml-2">{label}</span>;
}

function FilePathText({
  path,
  className,
}: {
  path: string;
  className?: string;
}) {
  return (
    <span className={cn("truncate", className)}>
      {formatLitePathDisplay(path)}
    </span>
  );
}

function formatLitePathDisplay(path: string) {
  return formatPochiFileDisplayPath(path, {
    homeDir: globalThis.POCHI_HOME_DIR,
  });
}

function HighlightedText({
  children,
  className,
}: {
  children?: string;
  className?: string;
}) {
  if (!children) {
    return null;
  }
  return (
    <span
      className={cn(
        "mx-1 break-words rounded font-semibold text-foreground",
        className,
      )}
    >
      {children}
    </span>
  );
}
