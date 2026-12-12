import { useNavigate } from "@/lib/hooks/use-navigate";
import { useUserStorage } from "@/lib/hooks/use-user-storage";
import { useDefaultStore } from "@/lib/use-default-store";
import { setDeliverExternalMessage } from "@/lib/vscode";
import { getSubAgentBackgroundJobId } from "@getpochi/common";
import { catalog } from "@getpochi/livekit";
import { useEffect } from "react";
import { FixedStateChatContextProvider } from "../lib/chat-state/fixed-state";
import { ChatPage } from "../page";
import { BackgroundTaskDetail } from "./background-task-debug-panel";
import { ChatSkeleton } from "./chat-skeleton";

/** Background tasks have an independent executor; their page only observes. */
export function SubtaskPage({ uid, cwd }: { uid: string; cwd: string }) {
  const store = useDefaultStore();
  const navigate = useNavigate();
  const { users } = useUserStorage();
  const task = store.useQuery(catalog.queries.makeTaskQuery(uid));

  // Fail fast instead of letting parent `sendMessage` wait 15s while this panel
  // is navigated away from its root task into a subtask view.
  useEffect(() => {
    return setDeliverExternalMessage(async (params) => ({
      error: `Target task "${params.taskId}" is currently displaying a subtask view. Return to the root task view to send it a message.`,
    }));
  }, []);

  if (!task) return <ChatSkeleton />;
  if (!task.parentId) throw new Error("Task does not belong to this panel.");
  const parentId = task.parentId;

  if (task.background) {
    return (
      <div className="flex h-screen flex-col">
        <FixedStateChatContextProvider>
          <BackgroundTaskDetail
            taskId={uid}
            backgroundJobId={getSubAgentBackgroundJobId(uid)}
            showDiagnostics={false}
            onBack={() =>
              navigate({
                to: "/task",
                search: { uid: parentId, storeId: store.storeId },
                replace: true,
              })
            }
          />
        </FixedStateChatContextProvider>
      </div>
    );
  }

  return (
    <ChatPage
      uid={uid}
      info={{ type: "open-task", uid, cwd }}
      user={users?.pochi}
    />
  );
}
