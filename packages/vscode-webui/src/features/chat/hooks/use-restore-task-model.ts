import { resolveModelFromId } from "@/lib/utils/resolve-model-from-id";
import type {
  DisplayModel,
  PochiTaskInfo,
} from "@getpochi/common/vscode-webui-bridge";
import type { Task } from "@getpochi/livekit";
import { useEffect, useMemo, useRef, useState } from "react";

/**
 * Selects the model a task should run with when its panel opens: the model
 * requested by the panel params (compact or spawned tasks), else the task's
 * own model.
 *
 * Returns `isRestoring`, true while a requested model is not yet selected, so
 * callers can hold off starting the first turn on the previous model.
 */
export const useRestoreTaskModel = ({
  task,
  info,
  isModelsLoading,
  models,
  selectedModelId,
  updateSelectedModelId,
}: {
  task: Task | undefined;
  info: PochiTaskInfo;
  isModelsLoading: boolean;
  models: DisplayModel[] | undefined;
  selectedModelId: string | undefined;
  updateSelectedModelId: (modelId: string) => void;
}) => {
  const restored = useRef(false);
  const infoModelId =
    info.type === "compact-task" || info.type === "new-task"
      ? info.modelId
      : undefined;
  const targetModelId = useMemo(
    () => resolveModelFromId(infoModelId, models)?.id,
    [infoModelId, models],
  );

  useEffect(() => {
    if (isModelsLoading || restored.current) return;

    const modelId = targetModelId ?? task?.modelId;
    if (modelId) {
      restored.current = true;
      updateSelectedModelId(modelId);
    }
  }, [task?.modelId, targetModelId, updateSelectedModelId, isModelsLoading]);

  // Once the requested model has been selected, later user changes must not
  // flip this back.
  const [settled, setSettled] = useState(false);
  const isSelected = !!targetModelId && selectedModelId === targetModelId;
  useEffect(() => {
    if (isSelected) setSettled(true);
  }, [isSelected]);

  const isRestoring =
    !!infoModelId &&
    !settled &&
    (isModelsLoading || (!!targetModelId && !isSelected));

  return { isRestoring };
};
