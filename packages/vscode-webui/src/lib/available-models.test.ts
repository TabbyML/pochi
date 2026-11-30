// @vitest-environment jsdom
import type { DisplayModel } from "@getpochi/common/vscode-webui-bridge";
import { signal } from "@preact/signals-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  modelList: undefined as unknown,
  isLoading: undefined as unknown,
  users: undefined as unknown,
}));

vi.mock("@/lib/vscode", () => ({
  vscodeHost: {
    readModelList: vi.fn(async () => ({
      modelList: host.modelList,
      isLoading: host.isLoading,
      reload: vi.fn(),
    })),
    readUserStorage: vi.fn(async () => host.users),
  },
}));
vi.mock("@quilted/threads/signals", () => ({
  threadSignal: (value: unknown) => value,
}));

import { readAvailableModels, resolveRequestedModel } from "./available-models";

const models = [
  {
    id: "pochi/google/gemini-2.5-flash",
    type: "vendor",
    vendorId: "pochi",
    modelId: "google/gemini-2.5-flash",
    options: {},
  },
  {
    id: "pochi/pochi/internal",
    type: "vendor",
    vendorId: "pochi",
    modelId: "pochi/internal",
    options: {},
  },
  { id: "openai/gpt-5", type: "provider", modelId: "gpt-5" },
] as unknown as DisplayModel[];

describe("available models", () => {
  beforeEach(() => {
    host.modelList = signal(models);
    host.isLoading = signal(false);
    host.users = signal({ pochi: { name: "me" } });
  });

  it("returns the same list as useModelList(true)", async () => {
    expect((await readAvailableModels()).map((m) => m.id)).toEqual([
      "pochi/google/gemini-2.5-flash",
      "openai/gpt-5",
    ]);

    host.users = signal({});
    expect((await readAvailableModels()).map((m) => m.id)).toEqual([
      "openai/gpt-5",
    ]);
  });

  it("waits for an in-flight model list load", async () => {
    const isLoading = signal(true);
    const modelList = signal<DisplayModel[]>([]);
    host.isLoading = isLoading;
    host.modelList = modelList;

    const pending = readAvailableModels();
    await new Promise((resolve) => setTimeout(resolve, 0));
    modelList.value = models;
    isLoading.value = false;

    expect((await pending).map((m) => m.id)).toContain("openai/gpt-5");
  });

  it("resolves aliases to the canonical model", async () => {
    await expect(
      resolveRequestedModel("google/gemini-2.5-flash"),
    ).resolves.toMatchObject({ id: "pochi/google/gemini-2.5-flash" });
  });

  it("lists valid IDs when the model is unavailable", async () => {
    await expect(resolveRequestedModel("missing/model")).rejects.toThrow(
      'Model "missing/model" is not available. Use one of: pochi/google/gemini-2.5-flash, openai/gpt-5.',
    );
  });
});
