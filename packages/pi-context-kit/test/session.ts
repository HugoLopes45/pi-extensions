import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, vi } from "vitest";

import contextKitExtension from "../extensions/index.ts";

const sessions: { dispose(): void }[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  vi.unstubAllEnvs();
});

interface SessionInput {
  responses: FauxResponseStep[];
  contextWindow?: number | undefined;
  /** Pi compacts when less than this is left of the window. */
  reserveTokens?: number | undefined;
  /** More options of the provider, such as its id. */
  faux?: { provider: string } | undefined;
  compactionEnabled?: boolean | undefined;
  contextKit?: unknown;
  keepRecentTokens?: number | undefined;
  legacyContextKit?: unknown;
  /** Loaded before pi-context-kit. */
  before?: ExtensionFactory | undefined;
  /** Loaded after pi-context-kit. */
  after?: ExtensionFactory | undefined;
  /** More of Pi's settings. */
  settings?: Record<string, unknown> | undefined;
}

/** Pi loads the extension from its file, or from its factory when other extensions surround it. */
function extensionsOf({ before, after }: SessionInput) {
  if (!before && !after)
    return {
      additionalExtensionPaths: [resolve(import.meta.dirname, "../extensions/index.ts")],
      extensionFactories: [],
    };
  return {
    additionalExtensionPaths: [],
    extensionFactories: [before, contextKitExtension, after].filter(
      (factory) => factory !== undefined,
    ),
  };
}

/** Pi's real session with the extension, and a provider that answers from `responses`. */
export async function startSession(input: SessionInput) {
  const {
    responses,
    contextWindow = 200_000,
    reserveTokens = 1_000,
    compactionEnabled = true,
    contextKit,
    keepRecentTokens = 1_000,
    legacyContextKit,
  } = input;
  const agentDir = mkdtempSync(join(tmpdir(), "pi-context-kit-agent-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-context-kit-cwd-"));
  writeFileSync(join(cwd, "a.ts"), "export const a = 1;\n".repeat(200));
  writeFileSync(join(cwd, "b.ts"), "export const b = 2;\n".repeat(1_000));
  writeFileSync(join(cwd, "block.ts"), `<log>${"b".repeat(19_000)}</log>`);
  // The extension finds its settings file through Pi's agent directory.
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const agentSettings = {
    ...(contextKit === undefined ? {} : { "context-kit": contextKit }),
    // The 0.3 block, which the extension imports once.
    ...(legacyContextKit === undefined ? {} : { contextKit: legacyContextKit }),
  };
  if (Object.keys(agentSettings).length > 0)
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(agentSettings));
  const faux = fauxProvider({
    ...input.faux,
    models: ["faux-1", "faux-2"].map((id) => ({
      id,
      contextWindow,
      maxTokens: 4_096,
      reasoning: true,
    })),
  });
  faux.setResponses(responses);
  const settings = {
    retry: { enabled: false },
    compaction: {
      enabled: compactionEnabled,
      reserveTokens,
      keepRecentTokens,
    },
    ...input.settings,
  };
  const settingsManager = SettingsManager.inMemory(settings);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  // Pi 1.0 faux usage counts a session's first prompt as input and cache write; without the cache every version reports the same tokens.
  modelRuntime.registerNativeProvider({
    ...faux.provider,
    streamSimple: (model, context, options) =>
      faux.provider.streamSimple(model, context, {
        ...options,
        cacheRetention: "none",
      }),
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...extensionsOf(input),
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model: faux.getModel(),
    thinkingLevel: "high",
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
    tools: ["read", "edit", "recall"],
  });
  sessions.push(session);
  return { session, faux, cwd, agentDir };
}
