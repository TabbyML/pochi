import type { Tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type CustomAgent, createClientTools, selectAgentTools } from "../index";

const ClientToolNames = [
  "applyDiff",
  "askFollowupQuestion",
  "attemptCompletion",
  "editNotebook",
  "executeCommand",
  "globFiles",
  "killBackgroundJob",
  "listFiles",
  "newTask",
  "readFile",
  "searchFiles",
  "renderWidget",
  "sendMessage",
  "startMonitor",
  "useSkill",
  "writeToFile",
].sort();

const RequiredAgentToolNames = ["attemptCompletion", "useSkill"].sort();

function createAgent(overrides: Partial<CustomAgent> = {}): CustomAgent {
  return {
    name: "test-agent",
    description: "Test agent",
    systemPrompt: "Test system prompt",
    ...overrides,
  };
}

function createTool(description: string): Tool {
  return { description } as Tool;
}

function toolNames(tools: Record<string, unknown>): string[] {
  return Object.keys(tools).sort();
}

describe("selectAgentTools", () => {
  it("does not include legacy todoWrite in the client tool registry", () => {
    expect(createClientTools()).not.toHaveProperty("todoWrite");
  });

  it("does not offer legacy background job tools", () => {
    expect(createClientTools()).not.toHaveProperty("startBackgroundJob");
    expect(createClientTools()).not.toHaveProperty(
      "readBackgroundJobOutput",
    );
  });

  it("returns all client tools and MCP tools when no agent filter is configured", () => {
    const mcpTool = createTool("MCP search");

    const tools = selectAgentTools({
      isSubTask: false,
      mcpTools: { mcpSearch: mcpTool },
    });

    expect(toolNames(tools)).toEqual([...ClientToolNames, "mcpSearch"].sort());
    expect(tools.mcpSearch).toBe(mcpTool);
    expect(tools).not.toHaveProperty("createReview");
  });

  it.each<[string[] | undefined]>([[undefined], [[]]])(
    "does not filter tools when agent tools are %s",
    (agentTools) => {
      const mcpTool = createTool("MCP lookup");

      const tools = selectAgentTools({
        agent: createAgent({ tools: agentTools }),
        isSubTask: false,
        mcpTools: { mcpLookup: mcpTool },
      });

      expect(toolNames(tools)).toEqual(
        [...ClientToolNames, "mcpLookup"].sort(),
      );
      expect(tools.mcpLookup).toBe(mcpTool);
    },
  );

  it("filters to declared agent tools plus required completion tools", () => {
    const mcpTool = createTool("MCP lookup");

    const tools = selectAgentTools({
      agent: createAgent({
        tools: [
          "readFile",
          "searchFiles",
          "executeCommand(git status)",
          "mcpLookup",
          "missingTool",
        ],
      }),
      isSubTask: false,
      mcpTools: { mcpLookup: mcpTool },
    });

    expect(toolNames(tools)).toEqual(
      [
        ...RequiredAgentToolNames,
        "executeCommand",
        "mcpLookup",
        "readFile",
        "searchFiles",
      ].sort(),
    );
    expect(tools.mcpLookup).toBe(mcpTool);
    expect(tools).not.toHaveProperty("executeCommand(git status)");
    expect(tools).not.toHaveProperty("missingTool");
  });

  it("extracts builtin tool names from file tool declarations with rules", () => {
    const tools = selectAgentTools({
      agent: createAgent({
        tools: [
          "readFile(src/**)",
          "readFile(pochi://-/plan.md)",
          "writeToFile(pochi://-/notes.md)",
          "applyDiff(src/**)",
          "editNotebook(src/**/*.ipynb)",
          "executeCommand(git status)",
        ],
      }),
      isSubTask: false,
    });

    expect(toolNames(tools)).toEqual(
      [
        ...RequiredAgentToolNames,
        "applyDiff",
        "editNotebook",
        "executeCommand",
        "readFile",
        "writeToFile",
      ].sort(),
    );
    expect(tools).not.toHaveProperty("readFile(src/**)");
    expect(tools).not.toHaveProperty("readFile(pochi://-/plan.md)");
    expect(tools).not.toHaveProperty("writeToFile(pochi://-/notes.md)");
    expect(tools).not.toHaveProperty("applyDiff(src/**)");
    expect(tools).not.toHaveProperty("editNotebook(src/**/*.ipynb)");
    expect(tools).not.toHaveProperty("executeCommand(git status)");
  });

  it("only enables askFollowupQuestion for the guide agent", () => {
    for (const agentName of ["test-agent", "planner"]) {
      const disallowed = selectAgentTools({
        agent: createAgent({
          name: agentName,
          tools: ["askFollowupQuestion", "readFile"],
        }),
        isSubTask: false,
      });

      expect(toolNames(disallowed)).toEqual(
        [...RequiredAgentToolNames, "readFile"].sort(),
      );
    }

    for (const agentName of ["guide"]) {
      const allowed = selectAgentTools({
        agent: createAgent({
          name: agentName,
          tools: ["askFollowupQuestion", "readFile"],
        }),
        isSubTask: false,
      });

      expect(toolNames(allowed)).toEqual(
        [
          ...RequiredAgentToolNames,
          "askFollowupQuestion",
          "readFile",
        ].sort(),
      );
    }
  });

  it("removes newTask from subtasks but keeps it for top-level agents", () => {
    const agent = createAgent({ tools: ["newTask", "readFile"] });

    const topLevelTools = selectAgentTools({
      agent,
      isSubTask: false,
    });
    const subTaskTools = selectAgentTools({
      agent,
      isSubTask: true,
    });

    expect(toolNames(topLevelTools)).toEqual(
      [...RequiredAgentToolNames, "newTask", "readFile"].sort(),
    );
    expect(toolNames(subTaskTools)).toEqual(
      [...RequiredAgentToolNames, "readFile"].sort(),
    );
  });

  it("does not expose background commands to subtasks", () => {
    const topLevelTools = selectAgentTools({ isSubTask: false });
    const subTaskTools = selectAgentTools({ isSubTask: true });
    const topLevelSchema = topLevelTools.executeCommand
      ?.inputSchema as z.ZodObject;
    const subTaskSchema = subTaskTools.executeCommand
      ?.inputSchema as z.ZodObject;

    expect(topLevelSchema.shape).toHaveProperty("background");
    expect(subTaskSchema.shape).not.toHaveProperty("background");
    expect(topLevelSchema.shape).toHaveProperty("description");
    expect(subTaskSchema.shape).not.toHaveProperty("description");
    expect(topLevelTools.executeCommand?.description).toContain(
      "Do not infer status from empty or partial file contents",
    );
    expect(subTaskTools.executeCommand?.description).not.toMatch(
      /background/i,
    );
    expect(subTaskSchema.shape.timeout?.description).not.toMatch(
      /background/i,
    );
    expect(topLevelTools).toHaveProperty("startMonitor");
    expect(topLevelTools).toHaveProperty("killBackgroundJob");
    expect(topLevelTools).toHaveProperty("sendMessage");
    expect(subTaskTools).not.toHaveProperty("startMonitor");
    expect(subTaskTools).not.toHaveProperty("killBackgroundJob");
    expect(subTaskTools).not.toHaveProperty("sendMessage");
    expect(topLevelTools.attemptCompletion?.description).toContain(
      "if you are only waiting on background commands or subagents",
    );
  });

  it.each([
    ["generic", undefined],
    ["unrestricted custom", createAgent()],
    ["empty tool list", createAgent({ tools: [] })],
  ])("does not expose nested delegation to %s subtasks", (_, agent) => {
    const mcpSearch = createTool("MCP search");
    const tools = selectAgentTools({
      agent,
      isSubTask: true,
      customAgents: [createAgent({ name: "explore" })],
      mcpTools: { mcpSearch },
    });

    expect(toolNames(tools)).toEqual(
      [
        ...ClientToolNames.filter(
          (name) =>
            ![
              "newTask",
              "startMonitor",
              "killBackgroundJob",
              "sendMessage",
            ].includes(name),
        ),
        "mcpSearch",
      ].sort(),
    );
    expect(tools.mcpSearch).toBe(mcpSearch);
  });

  it("exposes declared review source tools to reviewer agents", () => {
    const reviewerTools = selectAgentTools({
      agent: createAgent({
        name: "reviewer",
        tools: [
          "createReview",
          "executeCommand(gh pr diff *)",
          "executeCommand(sh */worktree-isolation/scripts/create-worktree.sh *)",
          "readFile",
        ],
      }),
      isSubTask: false,
    });
    const reviewerWithoutCreateReview = selectAgentTools({
      agent: createAgent({
        name: "reviewer",
        tools: ["readFile"],
      }),
      isSubTask: false,
    });
    const nonReviewerTools = selectAgentTools({
      agent: createAgent({
        name: "not-reviewer",
        tools: ["createReview", "readFile"],
      }),
      isSubTask: false,
    });

    expect(toolNames(reviewerTools)).toEqual(
      [
        ...RequiredAgentToolNames,
        "createReview",
        "executeCommand",
        "readFile",
      ].sort(),
    );
    expect(toolNames(reviewerWithoutCreateReview)).toEqual(
      [...RequiredAgentToolNames, "readFile"].sort(),
    );
    expect(toolNames(nonReviewerTools)).toEqual(
      [...RequiredAgentToolNames, "readFile"].sort(),
    );
  });

  it("lets MCP tools override client tools with the same name", () => {
    const mcpReadFile = createTool("MCP readFile override");

    const tools = selectAgentTools({
      agent: createAgent({ tools: ["readFile"] }),
      isSubTask: false,
      mcpTools: { readFile: mcpReadFile },
    });

    expect(toolNames(tools)).toEqual(
      [...RequiredAgentToolNames, "readFile"].sort(),
    );
    expect(tools.readFile).toBe(mcpReadFile);
  });

  it("passes tool creation options through selected client tools", () => {
    const customAgent = createAgent({
      name: "child-agent",
      description: "Runs child tasks",
    });
    const customResultSchema = z.object({
      ok: z.boolean(),
    });

    const tools = selectAgentTools({
      isSubTask: false,
      contentType: ["image/png"],
      customAgents: [customAgent],
      skills: [
        {
          name: "demo-skill",
          description: "Demonstrates skill injection",
          filePath: "/tmp/demo-skill/SKILL.md",
          instructions: "Do the thing.",
        },
        {
          name: "manual-skill",
          description: "Only users may invoke this skill",
          filePath: "/tmp/manual-skill/SKILL.md",
          instructions: "Do the manual thing.",
          disableModelInvocation: true,
        },
      ],
      attemptCompletionSchema: customResultSchema,
    });
    const completionInputSchema = tools.attemptCompletion
      ?.inputSchema as z.ZodType;

    expect(tools.readFile?.description).toContain("image/png");
    expect(tools.newTask?.description).toContain("child-agent");
    expect(tools.useSkill?.description).toContain("demo-skill");
    expect(tools.useSkill?.description).not.toContain("manual-skill");
    expect(
      completionInputSchema.safeParse({
        result: { ok: true },
      }).success,
    ).toBe(true);
    expect(
      completionInputSchema.safeParse({
        result: "plain text",
      }).success,
    ).toBe(false);
  });

  it("hides internal attemptTodoCompletion from newTask agent options", () => {
    const tools = selectAgentTools({
      isSubTask: false,
      customAgents: [
        createAgent({
          name: "child-agent",
          description: "Runs child tasks",
        }),
        createAgent({
          name: "attemptTodoCompletion",
          description: "Audit whether the main task todos are complete.",
        }),
      ],
    });

    expect(tools.newTask?.description).toContain("child-agent");
    expect(tools.newTask?.description).not.toContain("attemptTodoCompletion");
    expect(tools.newTask?.description).not.toContain(
      "Audit whether the main task todos are complete.",
    );
  });

  it("includes available models in newTask description when provided", () => {
    const toolsWithModels = selectAgentTools({
      isSubTask: false,
      models: [
        { id: "google/gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite" },
        { id: "anthropic/claude-sonnet-4.5" },
      ],
    });
    expect(toolsWithModels.newTask?.description).toContain(
      "Available models for the `model` parameter:",
    );
    expect(toolsWithModels.newTask?.description).toContain(
      "- google/gemini-3.5-flash-lite (Gemini 3.5 Flash Lite)",
    );
    expect(toolsWithModels.newTask?.description).toContain(
      "- anthropic/claude-sonnet-4.5",
    );

    const manyModels = selectAgentTools({
      isSubTask: false,
      models: Array.from({ length: 60 }, (_, i) => ({ id: `vendor/m${i}` })),
    });
    expect(manyModels.newTask?.description).toContain("- vendor/m49");
    expect(manyModels.newTask?.description).not.toContain("- vendor/m50");
    expect(manyModels.newTask?.description).toContain("- ...and 10 more");

    const toolsWithoutModels = selectAgentTools({
      isSubTask: false,
    });
    expect(toolsWithoutModels.newTask?.description).not.toContain(
      "Available models for the `model` parameter:",
    );
  });

  it("always injects required tools even when agent allowList omits them", () => {
    const tools = selectAgentTools({
      agent: createAgent({
        tools: ["readFile"],
      }),
      isSubTask: false,
    });

    expect(toolNames(tools)).toEqual(
      [...RequiredAgentToolNames, "readFile"].sort(),
    );
  });
});
