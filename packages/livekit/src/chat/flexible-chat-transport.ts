import { getErrorMessage } from "@ai-sdk/provider";
import type {
  AutoMemoryContext,
  Environment,
  MaybePromise,
  MessageMetadata,
  PochiProviderOptions,
  PochiRequestUseCase,
  TaskHistoryContext,
} from "@getpochi/common";
import {
  BackgroundJobNotification,
  formatters,
  getLogger,
  prompts,
} from "@getpochi/common";
import { hasActiveTodos } from "@getpochi/common/message-utils";
import * as R from "remeda";

import {
  type ClientTools,
  type CustomAgent,
  type McpTool,
  type NewTaskModelOption,
  type Skill,
  selectAgentTools,
} from "@getpochi/tools";
import {
  APICallError,
  type ChatRequestOptions,
  type ChatTransport,
  type FinishReason,
  type ModelMessage,
  type ProviderMetadata,
  type UIMessageChunk,
  convertToModelMessages,
  streamText,
  tool,
  wrapLanguageModel,
} from "ai";
import type z from "zod";
import type { BlobStore } from "../blob-store";
import { findBlob, makeDownloadFunction } from "../store-blob";
import type { LiveKitStore, Message, RequestData } from "../types";
import { makeRepairToolCall } from "./llm";
import { parseMcpToolSet } from "./mcp-utils";
import {
  createNewTaskMiddleware,
  createReasoningMiddleware,
  createToolCallMiddleware,
} from "./middlewares";
import { createModel } from "./models";
import {
  estimateTokens,
  estimateTotalTokens,
  getModelCalibrationFactor,
  getModelCalibrationKey,
  updateModelCalibration,
} from "./token-utils";

const logger = getLogger("FlexibleChatTransport");

export type OnStartCallback = (options: {
  messages: Message[];
  environment?: Environment;
  abortSignal?: AbortSignal;
  getters: PrepareRequestGetters;
}) => void;

export type FinishedRequestSnapshot = {
  systemPrompt: string;
  systemPromptTokens: number;
  toolsTokens: number;
  /**
   * The per-model calibration factor snapshotted at the start of this
   * request, used to compute `systemPromptTokens`/`toolsTokens` above. Passed
   * through so downstream consumers (e.g. `computeContextWindowUsage`) can
   * estimate the rest of the conversation with the same factor, rather than
   * re-reading a possibly-since-updated value.
   */
  calibrationFactor: number;
};

type ContentFilterMetadata = NonNullable<
  Extract<MessageMetadata, { kind: "assistant" }>["contentFilter"]
>;

export function extractContentFilterMetadata(
  providerMetadata: ProviderMetadata | undefined,
  finishReason: FinishReason,
  rawFinishReason?: string,
): ContentFilterMetadata | undefined {
  const anthropic = providerMetadata?.anthropic;
  if (
    anthropic &&
    (finishReason === "content-filter" || anthropic.stopDetails != null)
  ) {
    return {
      provider: "anthropic",
      ...(rawFinishReason !== undefined && { reason: rawFinishReason }),
      ...(anthropic.stopDetails !== undefined && {
        details: anthropic.stopDetails,
      }),
    };
  }

  const google = providerMetadata?.google ?? providerMetadata?.vertex;
  const promptFeedback = google?.promptFeedback;
  const hasPromptBlockReason =
    typeof promptFeedback === "object" &&
    promptFeedback !== null &&
    "blockReason" in promptFeedback &&
    promptFeedback.blockReason != null;
  if (google && (finishReason === "content-filter" || hasPromptBlockReason)) {
    return {
      provider: "google",
      ...(rawFinishReason !== undefined && { reason: rawFinishReason }),
      details: {
        promptFeedback: google.promptFeedback,
        safetyRatings: google.safetyRatings,
        finishMessage: google.finishMessage,
      },
    };
  }
}

/**
 * Abort the model request when no new chunk arrives within this window, to
 * prevent indefinitely stalled streams. Some models (e.g. Gemini) can stay
 * silent for a long time while thinking or before emitting a large tool call,
 * so keep this generous. It must stay below the server's 120s idle timeout,
 * otherwise the server would close the connection first.
 * See https://ai-sdk.dev/docs/ai-sdk-core/settings#timeout
 */
export const ChunkTimeoutMs = 60_000;

export const ChunkTimeoutErrorMessage = `The model stopped responding: no data was received for ${ChunkTimeoutMs / 1000} seconds.`;

/** @internal exported for testing */
export function createAbortAwareUIStreamTransform(
  abortSignal: AbortSignal | undefined,
) {
  let onAbort: (() => void) | undefined;
  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    start(controller) {
      if (!abortSignal) return;
      if (abortSignal.aborted) {
        controller.terminate();
        return;
      }
      onAbort = () => {
        controller.terminate();
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
    },
    transform(chunk, controller) {
      // `streamText` receives the same abort signal, but provider/SDK chunks can
      // already be queued locally when abort fires. Gate the UI stream too so
      // post-abort chunks cannot mutate the chat message state.
      if (abortSignal?.aborted) {
        controller.terminate();
        return;
      }
      if (chunk.type === "abort") {
        // `streamText` only aborts on its own when `timeout.chunkMs` elapses;
        // a user stop is handled above. Surface the timeout as an error so it
        // is shown as a retryable failure instead of a silent stop.
        logger.warn("Model stream stalled, aborted by chunk timeout", {
          abortOrigin: "chunk-timeout",
          chunkTimeoutMs: ChunkTimeoutMs,
        });
        controller.enqueue({
          type: "error",
          errorText: ChunkTimeoutErrorMessage,
        });
        controller.terminate();
        return;
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (onAbort) {
        abortSignal?.removeEventListener("abort", onAbort);
      }
    },
  });
}

export type PrepareRequestGetters = {
  getLLM: () => RequestData["llm"];
  getEffectiveContextWindow?: () => number | undefined;
  getEnvironment?: () => Promise<Environment>;
  getAutoMemory?: () => Promise<AutoMemoryContext | undefined>;
  /** Task transcript index; available even when long-term memory is off. */
  getTaskHistory?: () => Promise<TaskHistoryContext | undefined>;
  isTodoModeActive?: () => boolean;
  getMcpInfo?: () => MaybePromise<{
    toolset: Record<string, McpTool>;
    instructions: string;
  }>;
  getCustomAgents?: () => CustomAgent[] | undefined;
  /** Models the newTask tool may pick from; snapshotted to keep the prompt cacheable. */
  getModels?: () => NewTaskModelOption[] | undefined;
  getSkills?: () => Skill[] | undefined;
  /** The cwd of a subagent task under worktree isolation. */
  getSubagentWorktreePath?: (taskId: string) => Promise<string | undefined>;
};

export type ChatTransportOptions = {
  onStart?: OnStartCallback;
  getters: PrepareRequestGetters;
  isSubTask?: boolean;
  requestUseCase?: PochiRequestUseCase;
  store: LiveKitStore;
  blobStore: BlobStore;
  customAgent?: CustomAgent;
  attemptCompletionSchema?: z.ZodAny;
  systemPromptOverride?: string;
  onRequestFinished?: (snapshot: FinishedRequestSnapshot) => MaybePromise<void>;
};

export function getNumCompacts(messages: Message[]): number | undefined {
  const numCompacts = messages.reduce(
    (count, message) =>
      count +
      message.parts.filter(
        (part) => part.type === "text" && prompts.isCompact(part.text),
      ).length,
    0,
  );
  return numCompacts > 0 ? numCompacts : undefined;
}

export class FlexibleChatTransport implements ChatTransport<Message> {
  private readonly onStart?: OnStartCallback;
  private readonly getters: PrepareRequestGetters;
  private readonly isSubTask?: boolean;
  private readonly requestUseCase: PochiRequestUseCase;
  private readonly store: LiveKitStore;
  private readonly blobStore: BlobStore;
  private readonly customAgent?: CustomAgent;
  private readonly attemptCompletionSchema?: z.ZodAny;
  private readonly systemPromptOverride?: string;
  private readonly onRequestFinished?: ChatTransportOptions["onRequestFinished"];

  constructor(options: ChatTransportOptions) {
    this.onStart = options.onStart;

    this.getters = options.getters;
    this.isSubTask = options.isSubTask;
    this.requestUseCase = options.requestUseCase ?? "agent";
    this.store = options.store;
    this.blobStore = options.blobStore;
    this.customAgent = options.customAgent;
    this.attemptCompletionSchema = options.attemptCompletionSchema;
    this.systemPromptOverride = options.systemPromptOverride;
    this.onRequestFinished = options.onRequestFinished;
  }

  sendMessages: (
    options: {
      trigger: "submit-message" | "regenerate-message";
      chatId: string;
      messageId: string | undefined;
      messages: Message[];
      abortSignal: AbortSignal | undefined;
    } & ChatRequestOptions,
  ) => Promise<ReadableStream<UIMessageChunk>> = async ({
    chatId,
    messages,
    abortSignal,
  }) => {
    const numCompacts = getNumCompacts(messages);
    const llm = await this.getters.getLLM();
    const environment = await this.getters.getEnvironment?.();
    const autoMemory = await this.getters.getAutoMemory?.();
    // Browsing other tasks is the top-level agent's job, not a subagent's.
    const taskHistory = this.isSubTask
      ? undefined
      : await this.getters.getTaskHistory?.();
    messages = prompts.injectEnvironment(messages, environment) as Message[];
    messages = prompts.injectAutoMemory(messages, autoMemory) as Message[];
    const mcpInfo = await this.getters.getMcpInfo?.();
    const customAgents = this.getters.getCustomAgents?.();
    const models = this.isSubTask ? undefined : this.getters.getModels?.();
    const skills = this.getters.getSkills?.();
    const todoModeEnabled =
      !this.isSubTask && hasActiveTodos(environment?.todos);

    // Snapshot the per-model calibration factor once so every estimate
    // computed for this request agrees, even if another concurrent request
    // (for this model or another) updates calibration state while this one
    // is in flight.
    const modelCalibrationKey = getModelCalibrationKey(llm);
    const calibrationFactor = getModelCalibrationFactor(modelCalibrationKey);

    await this.onStart?.({
      messages,
      environment,
      abortSignal,
      getters: this.getters,
    });

    const model = createModel({ llm, taskId: chatId });
    const middlewares = [];

    if (!this.isSubTask) {
      middlewares.push(
        createNewTaskMiddleware(
          this.store,
          environment?.info.cwd,
          chatId,
          customAgents,
          this.getters.getSubagentWorktreePath,
        ),
      );
    }

    if (useReasoningMiddleware(llm)) {
      middlewares.push(createReasoningMiddleware());
    }

    if (llm.useToolCallMiddleware) {
      middlewares.push(
        createToolCallMiddleware(llm.type !== "google-vertex-tuning"),
      );
    }

    const mcpTools =
      mcpInfo?.toolset && parseMcpToolSet(this.blobStore, mcpInfo.toolset);

    // Tool ordering should be deterministic
    const tools = selectAgentTools({
      agent: this.customAgent,
      isSubTask: !!this.isSubTask,
      customAgents,
      models,
      contentType: llm.contentType,
      skills,
      attemptCompletionSchema: this.attemptCompletionSchema,
      mcpTools,
    });
    if (tools.readFile) {
      tools.readFile = handleReadFileOutput(this.blobStore, tools.readFile);
    }

    const generatedSystemPrompt = prompts.system(
      environment?.info?.customRules,
      this.customAgent,
      mcpInfo?.instructions,
      autoMemory,
      {
        todoModeEnabled,
        todos: environment?.todos,
        newTaskEnabled: !!tools.newTask,
        taskHistory,
      },
    );
    const systemPrompt = this.systemPromptOverride ?? generatedSystemPrompt;
    const systemPromptTokens = estimateTokens(systemPrompt, calibrationFactor);
    const toolsTokens = estimateTokens(
      JSON.stringify(tools),
      calibrationFactor,
    );

    const preparedMessages = await prepareMessages(messages);
    const llmMessages = formatters.llm(preparedMessages);
    const modelMessages = (await resolvePromise(
      await convertToModelMessages(
        llmMessages,
        // toModelOutput is invoked within convertToModelMessages, thus we need to pass the tools here.
        { tools },
      ),
    )) as ModelMessage[];

    const requestStartedAt = new Date();
    let contentFilterMetadata: ContentFilterMetadata | undefined;
    // Anthropic cache breakpoints are applied server-side based on `useCase`.
    const stream = streamText({
      providerOptions: {
        pochi: {
          taskId: chatId,
          storeId: this.store.storeId,
          client: globalThis.POCHI_CLIENT,
          useCase: this.requestUseCase,
          numCompacts,
        } satisfies PochiProviderOptions,
      },
      system: systemPrompt,
      messages: modelMessages,
      model: wrapLanguageModel({
        model,
        middleware: middlewares,
      }),
      abortSignal,
      tools,
      maxRetries: 0,
      timeout: {
        chunkMs: ChunkTimeoutMs,
      },
      // error log is handled in live chat kit.
      onError: () => {},
      experimental_repairToolCall: makeRepairToolCall(
        chatId,
        this.store.storeId,
        model,
      ),
      experimental_download: makeDownloadFunction(this.blobStore),
    });
    return stream
      .toUIMessageStream({
        onError: (error) => {
          if (APICallError.isInstance(error)) {
            // throw error so we can handle it on Chat class onError
            throw error;
          }
          return getErrorMessage(error);
        },
        originalMessages: preparedMessages,
        messageMetadata: ({ part }) => {
          if (part.type === "finish-step") {
            contentFilterMetadata = extractContentFilterMetadata(
              part.providerMetadata,
              part.finishReason,
              part.rawFinishReason,
            );
          }

          if (part.type === "finish") {
            const now = new Date();
            const duration = now.getTime() - requestStartedAt.getTime();
            const lastMessage = preparedMessages[preparedMessages.length - 1];
            const lastMessageMetadata =
              lastMessage?.role === "assistant" &&
              lastMessage.metadata?.kind === "assistant"
                ? lastMessage.metadata
                : undefined;

            const { inputTokens, inputTokenDetails, totalTokens } =
              part.totalUsage;
            if (inputTokens) {
              // Calibrate using *input* tokens only, against the raw
              // (uncalibrated) estimate of exactly the input content sent
              // for this request (system prompt + tools + messages).
              // Comparing against `totalTokens` instead would fold in
              // output/completion usage, which can include invisible
              // reasoning tokens we have no text to estimate from -- that
              // gap has nothing to do with our chars-per-token ratios and
              // would bias the factor for the wrong reason.
              const rawInputEstimate =
                (systemPromptTokens +
                  toolsTokens +
                  estimateTotalTokens(llmMessages, calibrationFactor)) /
                calibrationFactor;
              updateModelCalibration(
                modelCalibrationKey,
                inputTokens,
                rawInputEstimate,
              );
            }

            const isContentFiltered =
              part.finishReason === "content-filter" ||
              contentFilterMetadata !== undefined;

            return {
              kind: "assistant",
              totalTokens:
                totalTokens ||
                estimateTotalTokens(llmMessages, calibrationFactor),
              inputTokens,
              cacheReadTokens: inputTokenDetails.cacheReadTokens,
              // Lets downstream consumers tell apart real provider usage from
              // our heuristic fallback. Only set when true; keep undefined
              // otherwise so it's omitted.
              totalTokensIsEstimated: totalTokens ? undefined : true,
              finishReason: isContentFiltered
                ? "content-filter"
                : part.finishReason,
              contentFilter: contentFilterMetadata,
              startedAt: requestStartedAt,
              finishedAt: now,
              totalStreamingDuration:
                (lastMessageMetadata?.totalStreamingDuration ?? 0) + duration,
            } satisfies MessageMetadata;
          }
        },
        onFinish: async () => {
          await this.onRequestFinished?.({
            systemPrompt,
            systemPromptTokens,
            toolsTokens,
            calibrationFactor,
          });
        },
      })
      .pipeThrough(createAbortAwareUIStreamTransform(abortSignal));
  };

  reconnectToStream: (
    options: { chatId: string } & ChatRequestOptions,
  ) => Promise<ReadableStream<UIMessageChunk> | null> = async () => {
    return null;
  };
}

function prepareMessages(inputMessages: Message[]): Message[] {
  return convertDataReviewsToText(inputMessages);
}

/**
 * The reasoning middleware is opt-in via model configuration
 * (`useReasoningMiddleware`), falling back to a well-known model list when the
 * setting is not provided.
 */
function useReasoningMiddleware(llm: RequestData["llm"]): boolean {
  if (llm.useReasoningMiddleware !== undefined) {
    return llm.useReasoningMiddleware;
  }

  return "modelId" in llm && isWellKnownReasoningModel(llm.modelId);
}

function isWellKnownReasoningModel(model?: string): boolean {
  if (!model) return false;

  const models = [/glm-4.*/, /qwen3.*thinking/];
  const x = model.toLowerCase();
  for (const m of models) {
    if (x.match(m)?.length) {
      return true;
    }
  }
  return false;
}

async function resolvePromise(o: unknown): Promise<unknown> {
  const resolved = await o;
  if (R.isArray(resolved)) {
    return Promise.all(resolved.map((x) => resolvePromise(x)));
  }

  if (R.isObjectType(resolved)) {
    return Object.fromEntries(
      await Promise.all(
        Object.entries(resolved).map(async ([k, v]) => [
          k,
          await resolvePromise(v),
        ]),
      ),
    );
  }

  return resolved;
}

function handleReadFileOutput(
  blobStore: BlobStore,
  readFile: ClientTools["readFile"],
) {
  return tool({
    ...readFile,
    toModelOutput: ({ output }) => {
      if (output.type === "media") {
        const blob = findBlob(blobStore, new URL(output.data), output.mimeType);
        if (!blob) {
          return { type: "text", value: "Failed to load media." };
        }
        return {
          type: "content",
          value: [
            {
              type: "media",
              ...blob,
            },
          ],
        };
      }

      return {
        type: "json",
        value: output,
      };
    },
  });
}

type MessagePart = Message["parts"][number];

/** @internal exported for testing */
export function convertDataPartToText(
  part: MessagePart,
): MessagePart | MessagePart[] {
  if (part.type === "data-reviews") {
    return {
      type: "text" as const,
      text: prompts.renderReviewComments(part.data.reviews),
    };
  }
  if (part.type === "data-user-edits") {
    return {
      type: "text" as const,
      text: prompts.renderUserEdits(part.data.userEdits),
    };
  }
  if (part.type === "data-active-selection") {
    const text =
      part.data.activeSelection &&
      prompts.renderActiveSelection(part.data.activeSelection);
    return text ? [{ type: "text" as const, text }] : [];
  }
  if (part.type === "data-terminal-context") {
    const text = prompts.renderTerminalContext(part.data.textSelections);
    return text ? [{ type: "text" as const, text }] : [];
  }
  if (part.type === "data-bash-outputs") {
    return {
      type: "text" as const,
      text: prompts.renderBashOutputs(part.data.bashOutputs),
    };
  }
  if (part.type === "data-background-job-notification") {
    return {
      type: "text" as const,
      text: prompts.renderBackgroundJobNotification(
        BackgroundJobNotification.parse(part.data),
      ),
    };
  }
  return part;
}

function convertDataReviewsToText(messages: Message[]): Message[] {
  return messages.map((message) => ({
    ...message,
    parts: message.parts.flatMap(convertDataPartToText),
  }));
}
