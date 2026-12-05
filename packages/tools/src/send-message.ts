import z from "zod";
import { defineClientTool } from "./types";

export const SendMessageStatus = z.enum(["queued", "interrupted", "resumed"]);
export type SendMessageStatus = z.infer<typeof SendMessageStatus>;

const toolDef = {
  description:
    `- Sends a follow-up message to a background subagent or a spawned top-level task (started with newTask({ spawn: "task" })) by its taskId
- Works whether the target is running, waiting for an execution slot, waiting for an answer, or already finished (completed, failed, or stopped)
- A finished target is resumed with its full conversation history. For a background subagent, its new result arrives later as another background job notification; for a spawned top-level task, inspect progress via its transcript at pochi://$/transcripts/<taskId>.md
- A running target receives the message at its next step. Set interrupt: true to stop its in-flight response and act on the message right away; tool calls that have not started yet are skipped, while a tool call that is already running finishes first
- Only tasks spawned by the calling task can receive messages; fork agents and foreground subagents cannot receive messages`.trim(),
  inputSchema: z.object({
    taskId: z
      .string()
      .describe(
        "The taskId of the background subagent or spawned top-level task to send the message to.",
      ),
    message: z
      .string()
      .describe(
        "The follow-up instruction, correction, or answer for the target task. Write it as a complete instruction; the target only sees this message and its own history.",
      ),
    interrupt: z
      .boolean()
      .optional()
      .describe(
        "Optional, defaults to false. When true, stops the target's in-flight response (or skips unstarted queued tool calls) so it acts on this message immediately. Has no effect on a target that is not running.",
      ),
  }),
  outputSchema: z.object({
    success: z
      .boolean()
      .describe("Whether the message was delivered or queued."),
    status: SendMessageStatus.describe(
      "queued: the target will read the message at its next step (it was running with nothing to interrupt, waiting for an execution slot, or waiting for manual tool approval). interrupted: its in-flight response was stopped, or its pending tool calls were skipped/cancelled, and it continues with the message. resumed: the target was idle or finished and was restarted with the message.",
    ),
    taskId: z.string().describe("The taskId of the target task."),
  }),
};

export const sendMessage = defineClientTool(toolDef);
