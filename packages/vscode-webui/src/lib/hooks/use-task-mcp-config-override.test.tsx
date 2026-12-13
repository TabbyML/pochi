// @vitest-environment jsdom
import type { McpConfigOverride } from "@getpochi/common/vscode-webui-bridge";
import { serializeThreadSignalWithSnapshot } from "@getpochi/common/vscode-webui-bridge/thread-signal";
import { signal } from "@preact/signals-core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTaskMcpConfigOverride } from "./use-task-mcp-config-override";

const vscodeMocks = vi.hoisted(() => ({
  readMcpConfigOverride: vi.fn(),
}));

vi.mock("../vscode", () => ({
  vscodeHost: {
    readMcpConfigOverride: vscodeMocks.readMcpConfigOverride,
  },
}));

function makeWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

describe("useTaskMcpConfigOverride", () => {
  beforeEach(() => {
    vscodeMocks.readMcpConfigOverride.mockReset();
  });

  it("stays idle and skips host reads when taskId is missing", () => {
    const { result } = renderHook(() => useTaskMcpConfigOverride(undefined), {
      wrapper: makeWrapper(),
    });

    expect(result.current.mcpConfigOverride).toBeUndefined();
    expect(result.current.isLoading).toBe(false);
    expect(vscodeMocks.readMcpConfigOverride).not.toHaveBeenCalled();
  });

  it("loads mcpConfigOverride for the requested taskId", async () => {
    const override = { context7: { disabledTools: ["getLibraryDocs"] } };
    const setMcpConfigOverride = vi.fn(async (v: McpConfigOverride) => v);
    vscodeMocks.readMcpConfigOverride.mockResolvedValueOnce({
      value: serializeThreadSignalWithSnapshot(
        signal<McpConfigOverride | undefined>(override),
      ),
      setMcpConfigOverride,
    });

    const { result } = renderHook(() => useTaskMcpConfigOverride("parent-1"), {
      wrapper: makeWrapper(),
    });

    expect(result.current.isLoading).toBe(true);
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(vscodeMocks.readMcpConfigOverride).toHaveBeenCalledExactlyOnceWith(
      "parent-1",
    );
    expect(result.current.mcpConfigOverride).toEqual(override);
    expect(result.current.setMcpConfigOverride).toBe(setMcpConfigOverride);
  });

  it("waits for snapshot delivery before clearing isLoading and sees updates after initial", async () => {
    const hostSignal = signal<McpConfigOverride | undefined>(undefined);
    const serialized = serializeThreadSignalWithSnapshot(hostSignal);
    const updatedOverride = { github: { disabledTools: [] } };
    // Simulate a host write between returning `initial` and client `start()`.
    hostSignal.value = updatedOverride;
    let resolveSnapshot!: () => void;
    const deferredSerialized = {
      ...serialized,
      start: (...args: Parameters<typeof serialized.start>) =>
        new Promise<void>((resolve) => {
          resolveSnapshot = () => {
            void Promise.resolve(serialized.start(...args)).then(resolve);
          };
        }),
    };
    vscodeMocks.readMcpConfigOverride.mockResolvedValueOnce({
      value: deferredSerialized,
      setMcpConfigOverride: vi.fn(async (v: McpConfigOverride) => v),
    });

    const { result } = renderHook(() => useTaskMcpConfigOverride("parent-2"), {
      wrapper: makeWrapper(),
    });

    await waitFor(() => {
      expect(vscodeMocks.readMcpConfigOverride).toHaveBeenCalledWith(
        "parent-2",
      );
    });
    expect(result.current.isLoading).toBe(true);

    resolveSnapshot();
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(result.current.mcpConfigOverride).toEqual(updatedOverride);
  });
});
