import { prompts, serializeTaskReference } from "@getpochi/common";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MessageMarkdown, hideUserInvokedSkillInstructions } from "./markdown";

const { openFile, openExternal } = vi.hoisted(() => ({
  openFile: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock("@/features/chat", () => ({
  useReplaceJobIdsInContent: () => (content: string) => content,
}));

vi.mock("@/features/tools", () => ({
  FileBadge: ({ label }: { label: string }) => <span>{label}</span>,
  IssueBadge: () => null,
  BackgroundJobOutputBadge: ({ path }: { path: string }) => (
    <span data-testid="background-job-output-badge">{path}</span>
  ),
}));

vi.mock("./task-reference-badge", () => ({
  TaskReferenceBadge: ({
    id,
    title,
    onClick,
  }: { id: string; title: string; onClick?: () => void }) => (
    <span
      data-testid="task-reference-badge"
      data-task-id={id}
      onClick={onClick}
    >
      {title}
    </span>
  ),
}));

vi.mock("@/lib/vscode", () => ({
  isVSCodeEnvironment: () => false,
  vscodeHost: { openFile, openExternal },
}));

describe("MessageMarkdown", () => {
  beforeEach(() => {
    openFile.mockClear();
    openExternal.mockClear();
  });

  it("renders a task reference as a task badge", () => {
    const tag = serializeTaskReference({
      id: "task-1",
      path: "/tmp/transcripts/task-1.md",
      title: 'Fix "login" <bug>',
    });

    render(<MessageMarkdown>{`compare with ${tag} please`}</MessageMarkdown>);

    const badge = screen.getByTestId("task-reference-badge");
    expect(badge.getAttribute("data-task-id")).toBe("task-1");
    expect(badge.textContent).toBe('Fix "login" <bug>');
  });

  it("opens the transcript markdown when clicking a task reference badge", () => {
    const tag = serializeTaskReference({
      id: "task-1",
      path: "/tmp/transcripts/task-1.md",
      title: "Fix login bug",
    });

    render(<MessageMarkdown>{`compare with ${tag} please`}</MessageMarkdown>);

    fireEvent.click(screen.getByTestId("task-reference-badge"));
    expect(openFile).toHaveBeenCalledWith("/tmp/transcripts/task-1.md");
  });

  it("renders a task-reference tag without attributes as plain text", () => {
    render(
      <MessageMarkdown>
        {"draft <task-reference>Refactor the parser</task-reference> prompt"}
      </MessageMarkdown>,
    );

    expect(screen.queryByTestId("task-reference-badge")).toBeNull();
    expect(screen.getByText(/Refactor the parser/)).toBeTruthy();
  });

  it("does not treat a plain <task> tag as a task reference", () => {
    const { container } = render(
      <MessageMarkdown>
        {"split it into <task>Refactor</task> parts"}
      </MessageMarkdown>,
    );

    expect(screen.queryByTestId("task-reference-badge")).toBeNull();
    expect(container.textContent).toContain("<task>Refactor</task>");
  });

  it("renders text following a directly invoked skill", () => {
    const skillPrompt = prompts.skill({
      name: "find-skills",
      description: "Find skills",
      filePath: "/skills/find-skills.md",
      instructions: "# Find Skills\n\nRun `npx skills find <query>`.",
    });

    render(<MessageMarkdown>{`${skillPrompt}这个干啥的`}</MessageMarkdown>);

    const skillBadge = screen.getByText("/find-skills");
    expect(skillBadge).toBeTruthy();
    expect(skillBadge.parentElement?.textContent).toContain(
      "/find-skills这个干啥的",
    );
  });

  it.each([
    "/Users/me/.pochi/tasks/task-1/background-jobs/bgjob-cmd-abc.log",
    "C:\\Users\\me\\.pochi\\tasks\\task-1\\background-jobs\\bgjob-cmd-abc.log",
    "background-jobs/bgjob-cmd-abc.log",
    "pochi://~/background-jobs/bgjob-cmd-abc.log",
    "/Users/me/.pochi/terminals/term-abc.log",
    "pochi://terminals/term-abc.log",
  ])("renders the standalone transcript %s as a job output badge", (path) => {
    render(<MessageMarkdown>{`output at \`${path}\``}</MessageMarkdown>);

    expect(screen.getByTestId("background-job-output-badge").textContent).toBe(
      path,
    );
  });

  it.each([
    "tail -f /tmp/background-jobs/bgjob-cmd-abc.log",
    "cat pochi://~/background-jobs/bgjob-cmd-abc.log",
    "Get-Content C:\\tmp\\background-jobs\\bgjob-cmd-abc.log",
    "tail -f /Users/me/.pochi/terminals/term-abc.log",
    "https://example.com/background-jobs/bgjob-cmd-abc.log",
    "https://example.com/terminals/term-abc.log",
    "file:///tmp/background-jobs/bgjob-cmd-abc.log",
  ])("keeps the non-path snippet %s as inline code", (snippet) => {
    const { container } = render(
      <MessageMarkdown>{`\`${snippet}\``}</MessageMarkdown>,
    );

    expect(container.querySelector("code.inline-code")?.textContent).toBe(
      snippet,
    );
    expect(
      container.querySelector('[data-testid="background-job-output-badge"]'),
    ).toBeNull();
  });

  it("does not rewrite ordinary skill tag examples", () => {
    const example = `<skill id="example">Keep these instructions</skill>`;

    expect(hideUserInvokedSkillInstructions(example)).toBe(example);
  });

  it("splits adjacent full-width CJK punctuation out of bare autolinks", () => {
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);

    const { container } = render(
      <MessageMarkdown>
        {
          "- PR：https://github.com/TabbyML/pochi/pull/2105（已通过 pre-push 检查并推送至 origin）"
        }
      </MessageMarkdown>,
    );

    const linkButton = container.querySelector("button");
    expect(linkButton?.textContent).toBe(
      "https://github.com/TabbyML/pochi/pull/2105",
    );
    expect(container.textContent).toContain(
      "PR：https://github.com/TabbyML/pochi/pull/2105（已通过 pre-push 检查并推送至 origin）",
    );

    fireEvent.click(linkButton as HTMLButtonElement);
    expect(windowOpen).toHaveBeenCalledWith(
      "https://github.com/TabbyML/pochi/pull/2105",
      "_blank",
    );
    windowOpen.mockRestore();
  });

  it.each([
    [
      "https://example.com/path。",
      "https://example.com/path",
      "https://example.com/path。",
    ],
    [
      "https://example.com/path，详情见下",
      "https://example.com/path",
      "https://example.com/path，详情见下",
    ],
    [
      "www.example.com/docs（中文）",
      "www.example.com/docs",
      "www.example.com/docs（中文）",
    ],
  ])(
    "terminates bare autolink %s at full-width punctuation",
    (input, expectedLinkText, expectedFullText) => {
      const { container } = render(<MessageMarkdown>{input}</MessageMarkdown>);

      const linkButton = container.querySelector("button");
      expect(linkButton?.textContent).toBe(expectedLinkText);
      expect(container.textContent).toContain(expectedFullText);
    },
  );

  it("preserves explicit markdown links and CJK paths without full-width punctuation", () => {
    const { container } = render(
      <MessageMarkdown>
        {
          "[文档（中文）](https://example.com/a) 和 https://zh.wikipedia.org/wiki/中文"
        }
      </MessageMarkdown>,
    );

    const buttons = Array.from(container.querySelectorAll("button")).map(
      (b) => b.textContent,
    );
    expect(buttons).toEqual([
      "文档（中文）",
      "https://zh.wikipedia.org/wiki/中文",
    ]);
  });
});
