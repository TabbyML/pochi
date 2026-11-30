import { filterAvailableModels } from "@/lib/hooks/use-model-list";
import { resolveModelFromId } from "@/lib/utils/resolve-model-from-id";
import { vscodeHost } from "@/lib/vscode";
import type { UserInfo } from "@getpochi/common/configuration";
import type { DisplayModel } from "@getpochi/common/vscode-webui-bridge";
import { threadSignal } from "@quilted/threads/signals";

const ModelListLoadTimeoutMs = 10_000;

/**
 * Reads the models the user can select, the same list `useModelList(true)`
 * returns, waiting for an in-flight model list load to settle.
 */
export async function readAvailableModels(): Promise<DisplayModel[]> {
  const [result, userStorage] = await Promise.all([
    vscodeHost.readModelList(),
    vscodeHost.readUserStorage(),
  ]);
  const modelList = threadSignal(result.modelList);
  const isLoading = threadSignal(result.isLoading);
  const users = threadSignal<Record<string, UserInfo>>(userStorage);
  if (isLoading.value) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(finish, ModelListLoadTimeoutMs);
      const unsubscribe = isLoading.subscribe((loading) => {
        // Deferred: subscribe may call back before `unsubscribe` is bound.
        if (!loading) queueMicrotask(finish);
      });
      function finish() {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      }
    });
  }
  return filterAvailableModels(modelList.value, users.value) ?? [];
}

/**
 * Resolves a model requested through `newTask`'s `model` parameter, throwing
 * an error that lists the valid IDs so the LLM can correct its call.
 */
export async function resolveRequestedModel(
  model: string,
): Promise<DisplayModel> {
  const models = await readAvailableModels();
  const resolved = resolveModelFromId(model, models);
  if (resolved) return resolved;
  const available = models.map((m) => m.id);
  throw new Error(
    available.length > 0
      ? `Model "${model}" is not available. Use one of: ${available.join(", ")}.`
      : `Model "${model}" is not available: no models are configured.`,
  );
}
