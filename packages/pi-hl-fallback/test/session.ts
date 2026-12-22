import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  fauxAssistantMessage,
  fauxProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type FauxProviderHandle,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionServices,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { createMenuTui, menuDriver } from "pi-hl-utils/testing/menu-ui";
import { expect, onTestFinished, vi } from "vitest";

export const NAMES = ["alpha", "beta", "gamma"] as const;
type Name = (typeof NAMES)[number];

interface Options {
  chain?: string[];
  config?: string;
  /** Extra keys of the generated configuration. */
  settings?: Record<string, unknown> | undefined;
  /** The project's own file, and whether the user trusts the project. */
  project?: { config: string; trusted: boolean };
  mode?: "tui" | "print";
  /** False binds no user interface, as `pi -p` does. */
  ui?: boolean;
  /** Context windows of the three models. */
  windows?: Partial<Record<Name, number>>;
  retry?: { enabled: boolean; maxRetries?: number; baseDelayMs?: number };
  compaction?: boolean;
  /** Pi's compaction settings for one model. */
  modelOverrides?: Record<string, { reserveTokens: number }>;
  manager?: SessionManager;
  /** What `--model` names when Pi starts on `manager`. */
  model?: Name;
  /** The chain saved as Pi's default model. */
  saved?: string;
  before?: string[];
  after?: string[];
  /** Tokens that the provider reports for each answer, instead of a count of its text. */
  counted?: number;
  agentDir?: string;
  select?: boolean;
  setup?: (runtime: ModelRuntime, credentials: InMemoryCredentialStore) => unknown;
}

const sibling = (name: string) =>
  resolve(import.meta.dirname, "../..", name, "extensions/index.ts");

const DEFAULTS = {
  settings: {},
  chain: ["alpha/m", "beta/m", "gamma/m"],
  retry: { enabled: false },
  compaction: false,
  before: [],
  after: [],
  select: true,
  mode: "tui",
  ui: true,
  modelOverrides: {},
} satisfies Options;

function writeConfigs(agentDir: string, { config, settings, chain, project }: Options): void {
  const main = config ?? JSON.stringify({ ...settings, chains: { main: chain } });
  writeFileSync(join(agentDir, "hl-fallback.json"), main);
  if (!project) return;
  mkdirSync(join(agentDir, ".pi"), { recursive: true });
  writeFileSync(join(agentDir, ".pi", "hl-fallback.json"), project.config);
}

async function createModels({ windows = {}, setup }: Options) {
  const faux = (provider: Name): FauxProviderHandle =>
    fauxProvider({
      provider,
      models: [{ id: "m", contextWindow: windows[provider] ?? 32000 }],
    });
  const fauxes = {
    alpha: faux("alpha"),
    beta: faux("beta"),
    gamma: faux("gamma"),
  };
  const credentials = new InMemoryCredentialStore();
  const modelRuntime = await ModelRuntime.create({
    credentials,
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
  });
  for (const name of NAMES) modelRuntime.registerNativeProvider(fauxes[name].provider);
  modelRuntime.registerNativeProvider({
    ...fauxProvider({ provider: "locked", models: [{ id: "m" }] }).provider,
    auth: { apiKey: { name: "Locked key", resolve: async () => undefined } },
  });
  await setup?.(modelRuntime, credentials);
  return { fauxes, modelRuntime };
}

/** Binds a user interface that records what the user would see. */
async function bindUi(session: AgentSession, { mode, ui }: Pick<Options, "mode" | "ui">) {
  initTheme("dark");
  const notices: string[] = [];
  const statuses: (string | undefined)[] = [];
  let shown: Component | undefined;
  await session.bindExtensions({
    ...(ui && {
      uiContext: {
        ...session.extensionRunner.createContext().ui,
        notify: (message) => void notices.push(message),
        setStatus: (key, text) => {
          if (key === "hl-fallback") statuses.push(text);
        },
        confirm: async () => true,
        custom: (factory) =>
          new Promise((done) => {
            const { tui, keybindings } = createMenuTui();
            const { theme } = session.extensionRunner.createContext().ui;
            void Promise.resolve(factory(tui, theme, keybindings, done)).then(
              (component) => (shown = component),
            );
          }),
      },
    }),
    ...(mode && { mode }),
  });
  return { notices, statuses, menu: menuDriver(() => shown) };
}

export async function start(given: Options = {}) {
  const options = { ...DEFAULTS, ...given };
  const { retry, compaction, manager, before, after, select, project } = options;
  const agentDir = given.agentDir ?? mkdtempSync(join(tmpdir(), "hl-fallback-"));
  writeConfigs(agentDir, options);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  onTestFinished(() => void vi.unstubAllEnvs());
  const { fauxes, modelRuntime } = await createModels(options);
  const settingsManager = SettingsManager.inMemory(
    {
      ...(given.saved && {
        defaultProvider: "fallback",
        defaultModel: given.saved,
      }),
      retry,
      compaction: {
        enabled: compaction,
        reserveTokens: 1000,
        modelOverrides: options.modelOverrides,
        keepRecentTokens: 100,
      },
    },
    { projectTrusted: project?.trusted ?? false },
  );
  let effects = 0;
  const loaderOptions = {
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (pi: ExtensionAPI) =>
        pi.on("message_end", ({ message }) => {
          const { counted: totalTokens } = given;
          if (totalTokens === undefined || message.role !== "assistant") return undefined;
          if (message.stopReason === "error") return undefined;
          return {
            message: { ...message, usage: { ...message.usage, totalTokens } },
          };
        }),
      (pi: ExtensionAPI) =>
        pi.registerTool({
          name: "effect",
          label: "effect",
          description: "Has a side effect",
          parameters: { type: "object", properties: {} },
          async execute() {
            effects++;
            return {
              content: [{ type: "text", text: "done once" }],
              details: undefined,
            };
          },
        }),
    ],
    additionalExtensionPaths: [
      ...before.map(sibling),
      resolve(import.meta.dirname, "../extensions/index.ts"),
      ...after.map(sibling),
    ],
  };
  const paths = { cwd: agentDir, agentDir, settingsManager };

  // The CLI registers virtual models before it restores a session; the plain SDK path does not.
  async function resume(sessionManager: SessionManager) {
    const services = await createAgentSessionServices({
      ...paths,
      modelRuntime,
      resourceLoaderOptions: loaderOptions,
    });
    const model = given.model && fauxes[given.model].getModel();
    return createAgentSessionFromServices({
      services,
      sessionManager,
      ...(model && { model }),
    });
  }
  async function create() {
    const resourceLoader = new DefaultResourceLoader({
      ...paths,
      ...loaderOptions,
    });
    await resourceLoader.reload();
    expect(resourceLoader.getExtensions().errors).toEqual([]);
    return createAgentSession({
      ...paths,
      model: fauxes.alpha.getModel(),
      modelRuntime,
      resourceLoader,
      sessionManager: SessionManager.inMemory(agentDir),
    });
  }
  const { session } = await (manager ? resume(manager) : create());
  onTestFinished(() => session.dispose());
  const ui = await bindUi(session, options);
  if (select && !manager) {
    const virtual = modelRuntime.getModel("fallback", "main");
    if (!virtual) throw new Error("fallback/main is not registered");
    await session.setModel(virtual);
  }
  const served = () => NAMES.map((name) => fauxes[name].state.callCount);
  return {
    session,
    fauxes,
    ...ui,
    served,
    agentDir,
    modelRuntime,
    effects: () => effects,
  };
}

export const failure = (errorMessage: string) =>
  fauxAssistantMessage([], { stopReason: "error", errorMessage });

/** A failed HTTP response with provider headers. */
export const http =
  (status: number, headers: Record<string, string> = {}, text = "request failed") =>
  async (...[, options, , model]: Parameters<Extract<FauxResponseStep, Function>>) => {
    await options?.onResponse?.({ status, headers }, model);
    return failure(text);
  };

export const last = (session: AgentSession) => {
  const message = session.messages.at(-1);
  if (message?.role !== "assistant") throw new Error("No answer");
  return {
    model: message.model,
    provider: message.provider,
    stop: message.stopReason,
    error: message.errorMessage ?? "",
    text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
  };
};

export const HOUR = 3_600_000;
