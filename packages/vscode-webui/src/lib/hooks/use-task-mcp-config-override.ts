import { vscodeHost } from "@/lib/vscode";
import { threadSignal } from "@quilted/threads/signals";
import { useQuery } from "@tanstack/react-query";

/**
 * Hook to read and manage mcpConfigOverride for a task.
 * Uses ThreadSignal for real-time updates.
 * @useSignals this comment is needed to enable signals in this hook
 */
export const useTaskMcpConfigOverride = (taskId?: string | null) => {
  const { data, isLoading } = useQuery({
    queryKey: ["mcpConfigOverride", taskId],
    queryFn: () => {
      if (!taskId) {
        throw new Error("taskId is required");
      }
      return fetchMcpConfigOverride(taskId);
    },
    enabled: !!taskId,
    staleTime: Number.POSITIVE_INFINITY,
  });

  return {
    mcpConfigOverride: data?.value.value,
    setMcpConfigOverride: data?.setMcpConfigOverride,
    isLoading: !!taskId && isLoading,
  };
};

async function fetchMcpConfigOverride(taskId: string) {
  const result = await vscodeHost.readMcpConfigOverride(taskId);
  let started: unknown;
  const value = threadSignal({
    ...result.value,
    start(...args) {
      started = result.value.start(...args);
    },
  });
  await started;
  return {
    value,
    setMcpConfigOverride: result.setMcpConfigOverride,
  };
}
