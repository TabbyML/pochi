import type { UIMessage } from "ai";
import { z } from "zod";
import { Todo } from "./todo";
import { defineClientTool } from "./types";

export type SubTask = {
  clientTaskId: string;
  messages: UIMessage[];
  todos: Todo[];
};

export const SubagentIsolation = z.enum(["worktree"]);
export type SubagentIsolation = z.infer<typeof SubagentIsolation>;

// "none" gives models that fill in every optional parameter a way to not
// isolate; with "worktree" as the only value they would always isolate.
const NewTaskIsolation = z.enum(["none", "worktree"]);

export const NewTaskSpawn = z.enum(["subagent", "task"]);
export type NewTaskSpawn = z.infer<typeof NewTaskSpawn>;

export const CustomAgent = z.object({
  name: z.string().describe("The name of the custom agent."),
  description: z.string().describe("A brief description of the custom agent."),
  tools: z
    .array(z.string())
    .optional()
    .describe("List of tools the agent can use."),
  systemPrompt: z.string().describe("The system prompt for the custom agent."),
  model: z
    .string()
    .optional()
    .describe("The model to use for the custom agent."),
  omitAgentsMd: z
    .boolean()
    .optional()
    .describe(
      "Whether to omit workspace agent markdown such as AGENTS.md and README.pochi.md from the agent system prompt.",
    ),
  isolation: SubagentIsolation.optional().describe(
    'Set to "worktree" to always run the agent in an isolated git worktree.',
  ),
  _internal: z
    .object({
      resultSchema: z
        .string()
        .optional()
        .describe(
          "Internal zod schema expression for the attemptCompletion result.",
        ),
    })
    .optional()
    .describe("Internal built-in agent metadata."),
  filePath: z
    .string()
    .optional()
    .describe(
      "The file system path where this agent is defined. Used as the base directory for resolving any reference files mentioned in the system prompt.",
    ),
});

export type CustomAgent = z.infer<typeof CustomAgent>;

function makeCustomAgentToolDescription(customAgents?: CustomAgent[]) {
  if (!customAgents || customAgents.length === 0)
    return "No custom agents are available. You shall always leave the agentType parameter empty to use the default agent.";

  return `When using the newTask tool, the agentType parameter is optional. Leave it empty (None) to launch a generic sub agent, or specify one of the available agent types below to select a specialized agent.
Available agent types and the tools they have access to:

${(customAgents ?? [])
  .map((agent) => `### ${agent.name}\n${agent.description.trim()}`)
  .join("\n\n")}
`;
}

export type NewTaskModelOption = { id: string; name?: string };

/** Keeps the tool description bounded for users with many configured models. */
const MaxListedModels = 50;

function makeAvailableModelsDescription(models?: NewTaskModelOption[]) {
  if (!models || models.length === 0) return "";
  const listed = models.slice(0, MaxListedModels);
  const omitted = models.length - listed.length;
  return `
Available models for the \`model\` parameter:
${listed
  .map(({ id, name }) =>
    name && name !== id ? `- ${id} (${name})` : `- ${id}`,
  )
  .join("\n")}${omitted > 0 ? `\n- ...and ${omitted} more` : ""}
`;
}

export const inputSchema = z.object({
  description: z.string().describe("A short description of the task."),
  prompt: z
    .string()
    .describe("The detailed prompt for the task to be performed."),
  agentType: z
    .string()
    .optional()
    .describe(
      "Optional. The type of the specialized agent to use for the task. Leave empty (None) to launch a generic sub agent for the task.",
    ),
  background: z
    .boolean()
    .optional()
    .describe(
      "Optional, defaults to true. Background returns a backgroundJobId immediately and delivers the result later as a system notification; false blocks until the result is available.",
    ),
  isolation: NewTaskIsolation.optional().describe(
    'Optional, defaults to "none": the agent runs in the current checkout and sees the current branch and uncommitted changes. Set to "worktree" only when the agent will modify files and those changes must stay out of the current workspace, e.g. agents editing the same files in parallel. The agent then runs in a temporary git worktree created from the latest default branch, so it cannot see the current branch or uncommitted changes; never use it for read-only work such as exploring, planning, or reviewing. The worktree is removed if the agent makes no changes; otherwise its path and branch are reported back. With spawn "task", it instead creates a regular worktree from the HEAD commit of the current working directory (uncommitted changes are not carried over) that stays after the task ends.',
  ),
  spawn: NewTaskSpawn.optional().describe(
    'Optional, defaults to "subagent". Set to "task" only when the user explicitly asks for a new or separate task; it starts an independent top-level task in its own editor tab instead of a subagent. The task shows up in the user\'s task list, the user can follow and continue it, and it can launch its own agents. It always runs the default agent, so leave agentType empty. Only its task id and transcript path come back to you; background is ignored.',
  ),
  model: z
    .string()
    .optional()
    .describe(
      "Optional. The model to use for the task (e.g., <vendorId>/<modelId>, a Pochi model ID, or a provider model ID). For subagents, overrides the custom agent's default model and the parent task's selected model. For spawned tasks, initializes the new task with this model selected.",
    ),
  _meta: z
    .object({
      uid: z.string().describe("A unique identifier for the task."),
      sourceAttemptCompletion: z
        .object({
          toolCallId: z.string(),
          input: z.unknown(),
        })
        .optional()
        .describe("Internal source attemptCompletion call metadata."),
      todos: z.array(Todo).optional().describe("Internal source todos."),
    })
    .optional(),
  _transient: z
    .object({
      task: z.custom<SubTask>().describe("The inlined subtask result."),
    })
    .optional(),
});

export const createNewTaskTool = (
  customAgents?: CustomAgent[],
  models?: NewTaskModelOption[],
) =>
  defineClientTool({
    description:
      `Launch a new agent to handle complex, multi-step tasks autonomously.
${makeCustomAgentToolDescription(customAgents)}
${makeAvailableModelsDescription(models)}
Always include a reminder in your prompt to ensure the result will be submitted through the \`attemptCompletion\` tool.
If the task stops without submitting the result, it will return an error message.

When NOT to use the newTask tool:
- If you want to read a specific file path, use the readFile or globFiles tool instead of the newTask tool, to find the match more quickly
- If you are searching for a specific class definition like "class Foo", use the globFiles tool instead, to find the match more quickly
- If you are searching for code within a specific file or set of 2-3 files, use the readFile tool instead of the newTask tool, to find the match more quickly
- Other tasks that are not related to the agent descriptions above

Usage notes:
1. Launch agents with independent, non-overlapping assignments concurrently whenever possible; to do that, use a single message with multiple tool uses
2. When the agent is done, it will return a single message back to you. The result returned by the agent is not visible to the user. To show the user the result, you should send a text message back to the user with a concise summary of the result.
3. Write a highly detailed prompt so the agent can work autonomously, and specify exactly what information it should return in its final message. A background subagent or spawned top-level task (spawn: "task") can later receive follow-up instructions with sendMessage (using its taskId), which also resumes it after it has finished; foreground subagents cannot.
4. The agent's outputs should generally be trusted
5. Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, web fetches, etc.), since it is not aware of the user's intent
6. If the agent description mentions that it should be used proactively, then you should try your best to use it without the user having to ask for it first. Use your judgement.
7. Subagents run in the background by default; the result arrives later in a system notification. Set background to false when your next step depends on the result and you have nothing else to do meanwhile.
8. Set spawn to "task" only when the user explicitly asks you to start a new or separate task. Otherwise, always launch a subagent. A spawned task differs from a subagent:
   - The call returns right away with only the task id and transcript path. No result or completion notification follows, so do not wait for one.
   - The user follows and continues the task in its own tab, so you do not need to relay its result.
   - It does not see your conversation. Write a self-contained prompt with all the context it needs; do not ask it to report back to you.
   - It always runs the default agent. Leave agentType empty; if the work suits a specialized agent, say so in the prompt.
   - To check its progress or outcome later, read its transcript with readFile. You can also send it follow-up or steering instructions with sendMessage using its taskId.
      `.trim(),
    inputSchema,
    outputSchema: z.object({
      result: z.string().describe("The task completion result."),
      taskId: z
        .string()
        .optional()
        .describe(
          "Present when the subagent was started in the background or when spawning a top-level task; can be passed to sendMessage to follow up, steer, or resume it.",
        ),
      backgroundJobId: z
        .string()
        .optional()
        .describe(
          "Present when the subagent was started in the background; uses the bgjob-task- prefix and can be passed to killBackgroundJob to stop the subagent.",
        ),
    }),
  });
