import { vscodeHost } from "@/lib/vscode";
import type { UserInfo } from "@getpochi/common/configuration";
import type { DisplayModel } from "@getpochi/common/vscode-webui-bridge";
import { threadSignal } from "@quilted/threads/signals";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useUserStorage } from "./use-user-storage";

/** @useSignals this comment is needed to enable signals in this hook */
export const useModelList = (filterPochiModels: boolean) => {
  const { data, isLoading } = useQuery({
    queryKey: ["modelList"],
    queryFn: fetchModelList,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const { users } = useUserStorage();

  const modelList = useMemo(() => {
    return filterPochiModels
      ? filterAvailableModels(data?.modelList?.value, users)
      : data?.modelList?.value;
  }, [filterPochiModels, data?.modelList?.value, users]);

  return {
    modelList,
    isLoading,
    isFetching: !!data?.isLoading.value,
    reload: data?.reload,
  };
};

/**
 * Drops Pochi vendor models the user cannot use (signed out, or internal
 * `pochi/` models).
 */
export function filterAvailableModels(
  models: DisplayModel[] | undefined,
  users: Record<string, UserInfo> | undefined,
): DisplayModel[] | undefined {
  return models?.filter((model) => {
    if (model.type === "vendor" && model.vendorId === "pochi") {
      return !!users?.pochi && !model.modelId.startsWith("pochi/");
    }
    return true;
  });
}

async function fetchModelList() {
  const result = await vscodeHost.readModelList();
  return {
    modelList: threadSignal(result.modelList),
    isLoading: threadSignal(result.isLoading),
    reload: result.reload,
  };
}
