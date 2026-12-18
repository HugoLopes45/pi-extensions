import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { Writable } from "node:stream";
import { setTimeout as delay, setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Type } from "typebox";
import { Value } from "typebox/value";
import rpc from "vscode-jsonrpc/node";
const mode = process.argv[2];
// These servers outlive SIGTERM and a closed stdin, like a hung real server.
const stubborn =
  mode === "stubborn-server" || mode === "stubborn-garbage" || mode === "stubborn-mute";
if (stubborn) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
// A launch appends one line here, so a test can count launches without reading internals.
const spawnLog = process.argv[3];
if (spawnLog !== undefined && spawnLog !== "--ready") appendFileSync(spawnLog, `${process.pid}\n`);
const reader = new rpc.StreamMessageReader(process.stdin);
reader.partialMessageTimeout = 0;
const fragmented = new Writable({
  write(chunk: Buffer, _encoding, done) {
    void (async () => {
      for (const byte of chunk) {
        process.stdout.write(Buffer.of(byte));
        await tick();
      }
      done();
    })();
  },
});
const connection = rpc.createMessageConnection(
  reader,
  new rpc.StreamMessageWriter(mode === "fragmented" ? fragmented : process.stdout),
);
function frames(count: number, padding = 0): string {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    method: "noise",
    params: { text: "x".repeat(padding) },
  });
  return `Content-Length: ${body.length}\r\n\r\n${body}`.repeat(count);
}
const rawReplies = new Map<string | undefined, () => string>([
  ["invalid-frame", () => "Content-Length: 2\r\n\r\n{x"],
  ["stubborn-garbage", () => "Content-Length: 2\r\n\r\n{x"],
  ["endless-header", () => `X-Pad: ${"a".repeat(9 * 1024 * 1024)}`],
  // Per-frame reader work dominates a burst of tiny frames, so each frame carries about 1 KiB.
  ["burst", () => frames(16_000, 1024)],
  [
    "mixed-case-length",
    () =>
      `content-length: 1000\r\nContent-Length: 30\r\n\r\n{"jsonrpc":"2.0","method":"x"}${frames(10)}`,
  ],
  ["hex-length", () => `Content-Length: 0x1E\r\n\r\n{"jsonrpc":"2.0","method":"x"}${frames(10)}`],
  ["cr-cr", () => `Content-Length: 2\r\r\n\r\n{}${frames(10)}`],
  [
    "double-length",
    () =>
      `Content-Length: 1000\r\nContent-Length: 30x\r\n\r\n{"jsonrpc":"2.0","method":"x"}${frames(10)}`,
  ],
]);
const log = (event: string) => {
  if (spawnLog !== undefined) appendFileSync(spawnLog, `${event}\n`);
};
// A descendant that ignores SIGTERM and leaves `ms` after its parent exits, closing its stdin.
async function lingering(ms: number) {
  const child = spawn(process.execPath, [
    "-e",
    `process.on('SIGTERM', () => {}); process.stdin.on('end', () => setTimeout(() => process.exit(0), ${ms})); process.stdin.resume(); console.log('ready');`,
  ]);
  await once(child.stdout, "data");
  return { contents: "" };
}
// Replies that tests read carry extra fields next to the empty hover contents, so the hover still validates.
const replies = new Map<
  string | undefined,
  (token: rpc.CancellationToken) => object | Promise<object>
>([
  [
    "slow-shutdown",
    (token) => {
      token.onCancellationRequested(() => log("cancel"));
      return new Promise<never>(() => {});
    },
  ],
  ["chatty", () => ({ contents: "x".repeat(1024 * 1024) })],
  ["stubborn-server", () => ({ contents: "", pid: process.pid })],
  ["lingering-child", () => lingering(5)],
  ["slow-lingering-child", () => lingering(30)],
  [
    "grandchild",
    () => {
      spawn("sleep", ["60"]);
      return { group: process.pid };
    },
  ],
  [
    "stubborn-grandchild",
    async () => {
      const child = spawn("sh", ["-c", "trap '' TERM; echo ready; exec sleep 60"]);
      await once(child.stdout, "data");
      return { contents: "", group: process.pid };
    },
  ],
]);
const navigationModes = new Set<string | undefined>([
  "navigation",
  "special-targets",
  "malformed-definition",
]);
// Pull modes advertise a static diagnosticProvider; pull-dynamic registers the method after initialized.
const staticPullModes = new Set<string | undefined>([
  "caller-pull",
  "caller-mixed",
  "pull-incomplete-sibling",
  "pull-truncated-sibling",
  "pull-static",
  "pull-withdrawn",
  "pull-and-push",
  "pull-duplicate",
  "pull-error",
  "pull-cancel-once",
  "pull-cancel-always",
  "pull-progress-then-push",
  "pull-progress-forever",
  "pull-progress-forever-cancel",
  "pull-progress-restart",
  "pull-progress-open-late",
  "pull-progress-clean",
  "pull-empty-publish-clean",
  "pull-refresh-then-push",
  "pull-refresh-findings-then-push",
  "pull-progress-chatter",
  "publish-other-file",
  "publish-fifos",
  "publish-many",
  "publish-repeat",
  "publish-past-limit",
  "publish-kept-past-limit",
  "pull-empty-reopen",
  "pull-empty-reopen-versioned",
]);
const pullRegistration = { id: "pull", method: "textDocument/diagnostic" };
const typeNavigationModes = new Set<string | undefined>(["type-navigation"]);
const callModes = new Set<string | undefined>([
  "call-hierarchy",
  "call-hierarchy-several",
  "call-hierarchy-bogus",
]);
// Loading modes report project work, and their workspace symbol replies log when the server answered.
const loadingModes = new Set<string | undefined>([
  "progress-load",
  "progress-stuck",
  "progress-late",
  "server-status",
]);
const renameModes = new Set<string | undefined>([
  "rename-changes",
  "rename-versioned",
  "rename-overlap",
  "rename-stale",
  "rename-unverified",
  "rename-responsive",
  "rename-diverging",
  "rename-probe-stale",
  "rename-wrong-version",
  "rename-resource",
  "rename-outside",
  "rename-prepare-null",
  "rename-errors",
  "rename-many",
  "rename-huge",
]);
const formattingModes = new Set<string | undefined>(["format", "format-race", "format-errors"]);
const renameFileModes = new Set<string | undefined>([
  "rename-file",
  "rename-file-null",
  "rename-file-errors",
]);
const codeActionModes = new Set<string | undefined>([
  "code-actions",
  "code-actions-outside",
  "code-actions-silent",
]);
const codeActionRequest = Type.Object({
  textDocument: Type.Object({ uri: Type.String() }),
  context: Type.Object({ diagnostics: Type.Array(Type.Unknown()) }),
});
const resolvableAction = Type.Object({
  title: Type.String(),
  data: Type.Unknown(),
});
const renameRequest = Type.Object({
  textDocument: Type.Object({ uri: Type.String() }),
  newName: Type.String(),
});
const renameFilesRequest = Type.Object({
  files: Type.Array(Type.Object({ oldUri: Type.String(), newUri: Type.String() })),
});
function replaceAt(line: number, start: number, end: number, newText: string) {
  return {
    range: { start: { line, character: start }, end: { line, character: end } },
    newText,
  };
}
// The outside target is outside-<project directory name>.ts in the parent directory.
function outsideUri(uri: string): string {
  const name = new URL(".", uri).pathname.split("/").at(-2);
  return new URL(`../outside-${name}.ts`, uri).href;
}
const textDocumentUri = Type.Object({
  textDocument: Type.Object({ uri: Type.String() }),
});
const textDocumentPosition = Type.Object({
  textDocument: Type.Object({ uri: Type.String() }),
  position: Type.Object({ line: Type.Integer(), character: Type.Integer() }),
});
// Reports the 0-based position the controller sent, so tests can check the resolved target.
function echoPosition(params: unknown): object {
  if (!Value.Check(textDocumentPosition, params)) throw new Error("Invalid hover fixture request");
  return { contents: `${params.position.line}:${params.position.character}` };
}
function span(line: number, character: number) {
  return {
    start: { line, character },
    end: { line, character: character + 1 },
  };
}
function location(uri: string, line: number, character: number) {
  return { uri, range: span(line, character) };
}
function fileOperations() {
  return renameFileModes.has(mode)
    ? { workspace: { fileOperations: { willRename: true, didRename: true } } }
    : {};
}
function codeActions() {
  return codeActionModes.has(mode) ? { codeActionProvider: { resolveProvider: true } } : {};
}
const callers = mode?.startsWith("caller-");
let changedSource = false;
function callerFindings(uri: string) {
  if (mode === "caller-pull" && !changedSource) return [];
  if (!uri.endsWith("/caller.ts") && !uri.endsWith("/more7.ts")) return [];
  const source = readFileSync(new URL("index.ts", uri), "utf8");
  return source.includes("value = 1") && !source.includes("export {};") ? [] : [finding(2554)];
}
connection.onRequest("textDocument/documentSymbol", () =>
  mode === "caller-large" || mode === "caller-context" || mode === "caller-body"
    ? Array.from({ length: mode === "caller-large" ? 2001 : 13 }, (_, line) => ({
        name: "x",
        kind: 14,
        range:
          mode === "caller-body" && line === 0
            ? { start: span(0, 6).start, end: span(2, 6).end }
            : span(line, 6),
        selectionRange: span(line, 6),
      })).filter((_, line) => mode !== "caller-body" || line === 0 || line >= 3)
    : [
        {
          name: "value",
          kind: 12,
          range: span(mode === "caller-marker" ? 1 : 0, 6),
          selectionRange: span(mode === "caller-marker" ? 1 : 0, 6),
          children: [
            {
              name: "n",
              kind: 13,
              range: span(0, 12),
              selectionRange: span(0, 12),
            },
          ],
        },
      ],
);
const targetLine = mode === "caller-context" ? 12 : mode === "caller-body" ? 0 : undefined;
const childReferences = Promise.withResolvers<void>();
connection.onRequest("textDocument/references", async (params: unknown) => {
  if (!Value.Check(textDocumentPosition, params)) throw new Error("Invalid reference request");
  if (params.position.character === 12) {
    childReferences.resolve();
    return [];
  }
  if (mode === "caller-push") log("references");
  if (targetLine !== undefined && params.position.line !== targetLine) return [];
  if (mode === "caller-batched") await childReferences.promise;
  if (params.position.character !== 6) throw new Error("Wrong reference position");
  return [
    "caller.ts",
    "caller.ts",
    ...(openText.get(params.textDocument.uri)?.includes("fanout")
      ? Array.from({ length: 10 }, (_, i) => `more${i}.ts`)
      : []),
  ].map((name) => location(new URL(name, params.textDocument.uri).href, 0, 0));
});
function capabilities() {
  return {
    textDocumentSync: mode === "sync-open-close" ? { openClose: true, change: 0 } : 1,
    hoverProvider: true,
    documentSymbolProvider: callers,
    referencesProvider: callers,
    ...(navigationModes.has(mode) ? { definitionProvider: true } : {}),
    ...(staticPullModes.has(mode) ? { diagnosticProvider: true } : {}),
    ...(typeNavigationModes.has(mode)
      ? { typeDefinitionProvider: true, implementationProvider: true }
      : {}),
    ...(callModes.has(mode) ? { callHierarchyProvider: true } : {}),
    ...(mode === "workspace-symbols" || loadingModes.has(mode)
      ? { workspaceSymbolProvider: true }
      : {}),
    ...(renameModes.has(mode) ? { renameProvider: { prepareProvider: true } } : {}),
    documentFormattingProvider: formattingModes.has(mode),
    ...fileOperations(),
    ...codeActions(),
    positionEncoding: mode === "wrong-encoding" ? "utf-8" : "utf-16",
  };
}
// Loading modes announce work before the initialize reply, so the first query starts while the server is busy.
async function startLoading() {
  void connection.sendRequest("window/workDoneProgress/create", { token: "load" }).then(
    (reply) => log(`create ${reply === null ? "null" : "other"}`),
    () => log("create failed"),
  );
  await connection.sendNotification("$/progress", {
    token: "load",
    value: { kind: "begin", title: "Loading" },
  });
  log("begin");
  if (mode === "progress-stuck") return;
  setTimeout(() => {
    log(`end ${Date.now()}`);
    void connection.sendNotification("$/progress", {
      token: "load",
      value: { kind: "end" },
    });
  }, 400);
}
async function startStatus() {
  await connection.sendNotification("experimental/serverStatus", {
    health: "ok",
    quiescent: false,
  });
  setTimeout(() => {
    log(`quiet ${Date.now()}`);
    void connection.sendNotification("experimental/serverStatus", {
      health: "ok",
      quiescent: true,
    });
  }, 400);
}
const initializeRequest = Type.Object({
  initializationOptions: Type.Optional(Type.Unknown()),
  workspaceFolders: Type.Optional(Type.Unknown()),
  capabilities: Type.Object({
    workspace: Type.Optional(Type.Object({ workspaceFolders: Type.Optional(Type.Unknown()) })),
  }),
});
// What the client sent for the wire check; test/wire reports it back.
let initializationOptions: unknown;
let workspaceFolders: unknown;
let workspaceFoldersSupport: unknown;
const received: { method: string; params?: unknown }[] = [];
connection.onRequest("initialize", async (params: unknown) => {
  if (Value.Check(initializeRequest, params)) {
    initializationOptions = params.initializationOptions;
    workspaceFolders = params.workspaceFolders;
    workspaceFoldersSupport = params.capabilities.workspace?.workspaceFolders;
  }
  if (mode === "slow-init") await delay(600);
  if (mode === "tab-length")
    process.stdout.write(
      'X-Pad: a\nb\r\nContent-Length:\t30\r\n\r\n{"jsonrpc":"2.0","method":"x"}',
    );
  if (mode === "backpressure")
    setImmediate(() => {
      process.stdin.pause();
      setTimeout(() => {}, 60000);
    });
  if (mode === "oversized")
    await connection.sendNotification("noise", {
      text: "x".repeat(9 * 1024 * 1024),
    });
  if (mode === "progress-load" || mode === "progress-stuck") await startLoading();
  if (mode === "server-status") await startStatus();
  return { capabilities: capabilities() };
});
let hovers = 0;
// Error answers of the hover modes.
function hoverError(): rpc.ResponseError | undefined {
  if (mode === "error-hover") return new rpc.ResponseError(-32603, "hover failed");
  if (mode === "long-error") return new rpc.ResponseError(-32603, "z".repeat(5000));
  hovers += 1;
  if (mode === "content-modified-once" && hovers === 1)
    return new rpc.ResponseError(-32801, "content modified");
  return undefined;
}
connection.onRequest(
  "textDocument/hover",
  async (params: unknown, token: rpc.CancellationToken): Promise<object> => {
    if (mode === "ignore") {
      token.onCancellationRequested(() => log("cancel"));
      return new Promise<never>(() => {});
    }
    const error = hoverError();
    if (error) throw error;
    if (mode === "echo-position") return echoPosition(params);
    if (mode === "publish-kept-past-limit" && unopenedBase)
      publishFindings(unopenedBase, laterUnopenedNames);
    const raw = rawReplies.get(mode);
    if (raw) {
      process.stdout.write(raw());
      return new Promise<never>(() => {});
    }
    const reply = replies.get(mode);
    if (reply) return reply(token);
    if (mode === "effects")
      return {
        reply: await connection.sendRequest("workspace/applyEdit", {
          edit: { changes: {} },
        }),
      };
    return { contents: { kind: "plaintext", value: "const value: number" } };
  },
);
const workspaceQuery = Type.Object({ query: Type.String() });
// Answers by query: "bogus" is malformed, "pathonly" omits the range, "many" exceeds the fifty-symbol cap.
// Other queries start the range at column 0, as tsserver does for a declaration, so the name sits later.
function workspaceSymbols(query: string): unknown[] {
  const uri = synchronized ?? "file:///fixture-unopened";
  if (query === "bogus") return [{ bogus: 1 }];
  if (query === "pathonly") return [{ name: query, kind: 13, location: { uri } }];
  if (query === "many")
    return Array.from({ length: 60 }, (_, line) => ({
      name: `${query}${line}`,
      kind: 13,
      location: location(uri, line, 0),
    }));
  return [{ name: query, kind: 13, location: location(uri, 0, 0) }];
}
connection.onRequest("workspace/symbol", (params: unknown): unknown[] => {
  if (!Value.Check(workspaceQuery, params))
    throw new Error("Invalid workspace symbol fixture request");
  if (loadingModes.has(mode)) log(`symbol ${Date.now()}`);
  return workspaceSymbols(params.query);
});
connection.onRequest("textDocument/typeDefinition", (params: unknown): object => {
  if (!Value.Check(textDocumentUri, params))
    throw new Error("Invalid type definition fixture request");
  return location(params.textDocument.uri, 0, 6);
});
connection.onRequest("textDocument/implementation", (params: unknown): object => {
  if (!Value.Check(textDocumentUri, params))
    throw new Error("Invalid implementation fixture request");
  return location(new URL("./impl.ts", params.textDocument.uri).href, 2, 0);
});
connection.onRequest("textDocument/prepareRename", (params: unknown): object | null => {
  if (!Value.Check(textDocumentPosition, params))
    throw new Error("Invalid prepareRename fixture request");
  return mode === "rename-prepare-null" ? null : span(0, 6);
});
// Formatting removes the indentation of each line, reading the file as the server sees it on disk.
connection.onRequest("textDocument/formatting", (params: unknown): object[] => {
  if (!Value.Check(textDocumentUri, params)) throw new Error("Invalid formatting fixture request");
  const file = fileURLToPath(params.textDocument.uri);
  log("format");
  // A race rewrites the file after the server read it, as a save by another program would.
  if (mode === "format-race") writeFileSync(file, "    const other = 3;\n");
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line, index) => {
      const indent = /^[ \t]*/u.exec(line)?.[0] ?? "";
      return indent.length === 0 ? [] : [replaceAt(index, 0, indent.length, "")];
    });
});
const openText = new Map<string, string>();
function importEdit(uri: string, name: string) {
  if (mode === "rename-unverified") return replaceAt(0, 9, 14, name);
  const lines = openText.get(uri)?.split("\n") ?? [];
  const line = lines.findIndex((text) => text.includes("value"));
  return replaceAt(
    Math.max(0, line),
    9,
    14,
    mode === "rename-diverging" && line > 0 ? "unexpected" : name,
  );
}

const openVersions = new Map<string, number>();
function workspaceChanges(changes: Record<string, object[]>) {
  const entries = Object.entries(changes);
  if (mode === "rename-probe-stale") {
    if (![...openText.values()].some((text) => text.startsWith("\n"))) return { changes };
    return {
      documentChanges: entries.map(([uri, edits]) => ({
        textDocument: { uri, version: uri.endsWith("index.ts") ? 7 : null },
        edits,
      })),
    };
  }
  if (
    ["rename-unverified", "rename-responsive", "rename-diverging"].includes(mode ?? "") ||
    (mode !== "rename-versioned" && !entries.every(([uri]) => openVersions.has(uri)))
  )
    return { changes };
  return {
    documentChanges: entries.map(([uri, edits]) => ({
      textDocument: {
        uri,
        version: mode === "rename-wrong-version" ? 1 : (openVersions.get(uri) ?? null),
      },
      edits,
    })),
  };
}

// index.ts holds `const value = 1;` and other.ts holds `import { value } from "./index";`.
connection.onRequest("textDocument/rename", (params: unknown): object => {
  if (!Value.Check(renameRequest, params)) throw new Error("Invalid rename fixture request");
  const { uri } = params.textDocument;
  const sibling = new URL("./other.ts", uri).href;
  const local = replaceAt(0, 6, 11, params.newName);
  const imported = importEdit(sibling, params.newName);
  if (mode === "rename-overlap")
    return { changes: { [uri]: [local, replaceAt(0, 8, 10, params.newName)] } };
  if (mode === "rename-stale")
    return {
      documentChanges: [{ textDocument: { uri, version: 7 }, edits: [local] }],
    };
  // index.ts and eleven importers, other0.ts to other10.ts, hold the symbol.
  if (mode === "rename-many") {
    const changes: Record<string, object[]> = { [uri]: [local] };
    for (let index = 0; index < 11; index += 1)
      changes[new URL(`./other${index}.ts`, uri).href] = [imported];
    return workspaceChanges(changes);
  }
  // Past the 1 MiB snapshot limit, so the file is written but cannot be read back.
  if (mode === "rename-huge")
    return {
      changes: { [uri]: [replaceAt(0, 6, 11, "x".repeat(1024 * 1024))] },
    };
  if (mode === "rename-resource") return { documentChanges: [{ kind: "create", uri: sibling }] };
  if (mode === "rename-outside")
    return {
      changes: {
        [uri]: [local],
        [outsideUri(uri)]: [replaceAt(0, 0, 4, params.newName)],
      },
    };
  return workspaceChanges({ [uri]: [local], [sibling]: [imported] });
});
// Call hierarchy items are named after the item they answer for, so a test sees which item was sent.
function callItem(name: string, uri: string, line: number, character: number) {
  return {
    name,
    kind: 12,
    uri,
    range: span(line, character),
    selectionRange: span(line, character),
  };
}
const callItemParams = Type.Object({
  item: Type.Object({ name: Type.String(), uri: Type.String() }),
});
connection.onRequest("textDocument/prepareCallHierarchy", (params: unknown): object[] => {
  if (!Value.Check(textDocumentPosition, params))
    throw new Error("Invalid prepare call hierarchy fixture request");
  const { uri } = params.textDocument;
  if (mode === "call-hierarchy-several")
    return [callItem("value", uri, 0, 6), callItem("other", uri, 1, 0)];
  return [callItem("value", uri, 0, 6)];
});
connection.onRequest("callHierarchy/incomingCalls", (params: unknown): object[] => {
  if (!Value.Check(callItemParams, params))
    throw new Error("Invalid incoming calls fixture request");
  if (mode === "call-hierarchy-bogus") return [{ bogus: 1 }];
  const from = callItem(
    `caller of ${params.item.name}`,
    new URL("./caller.ts", params.item.uri).href,
    2,
    4,
  );
  return [{ from, fromRanges: [span(2, 4)] }];
});
connection.onRequest("callHierarchy/outgoingCalls", (params: unknown): object[] => {
  if (!Value.Check(callItemParams, params))
    throw new Error("Invalid outgoing calls fixture request");
  const to = callItem(
    `callee of ${params.item.name}`,
    new URL("./callee.ts", params.item.uri).href,
    0,
    0,
  );
  return [{ to, fromRanges: [span(1, 2)] }];
});
// index.ts imports "./lib"; the edit names the moved module "./util" at characters 23 to 28.
connection.onRequest("workspace/willRenameFiles", (params: unknown): object | null => {
  if (!Value.Check(renameFilesRequest, params))
    throw new Error("Invalid willRenameFiles fixture request");
  if (mode === "rename-file-null") return null;
  const [moved] = params.files;
  if (moved === undefined) throw new Error("willRenameFiles fixture request has no file");
  return workspaceChanges({
    [new URL("./index.ts", moved.oldUri).href]: [replaceAt(0, 23, 28, "./util")],
  });
});
// The first action takes its title from the diagnostics the request carried; the third needs resolve.
connection.onRequest("textDocument/codeAction", (params: unknown): object[] => {
  if (!Value.Check(codeActionRequest, params))
    throw new Error("Invalid code action fixture request");
  const { uri } = params.textDocument;
  const edits = { [uri]: [replaceAt(0, 0, 5, "let")] };
  return [
    {
      title: `Fix ${params.context.diagnostics.length} diagnostics`,
      kind: "quickfix",
      isPreferred: true,
      edit: {
        changes:
          mode === "code-actions-outside"
            ? { ...edits, [outsideUri(uri)]: [replaceAt(0, 0, 4, "gone")] }
            : edits,
      },
    },
    {
      title: "Run tool",
      kind: "source",
      command: { title: "Run tool", command: "tool.run" },
    },
    { title: "Resolve me", kind: "refactor", data: { id: 1 } },
  ];
});
connection.onRequest("codeAction/resolve", (params: unknown): object => {
  if (!Value.Check(resolvableAction, params)) throw new Error("Invalid resolve fixture request");
  const uri = synchronized ?? "file:///fixture-unopened";
  return {
    ...params,
    edit: { changes: { [uri]: [replaceAt(0, 0, 5, "var")] } },
  };
});
connection.onRequest("textDocument/definition", (params: unknown): object => {
  if (mode === "malformed-definition") return { bogus: 1 };
  if (!Value.Check(textDocumentUri, params)) throw new Error("Invalid definition fixture request");
  const { uri } = params.textDocument;
  if (mode === "special-targets")
    return [
      location(new URL("./link.ts", uri).href, 0, 0),
      location(new URL("./pipe.ts", uri).href, 0, 0),
    ];
  const link = {
    targetUri: uri,
    targetRange: span(0, 6),
    targetSelectionRange: span(0, 6),
  };
  return [link, link, location("file:///outside/elsewhere.ts", 2, 0)];
});
// Synchronization modes log each document notification with the version it carries.
const syncLog = mode === "sync-log" || mode === "sync-open-close";
const opened = Type.Object({
  textDocument: Type.Object({ uri: Type.String(), version: Type.Integer() }),
});
function finding(code: number | string) {
  return {
    message: "Untrusted diagnostic prose",
    code,
    severity: 1,
    range: {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 1 },
    },
  };
}
const changedText = Type.Object({
  contentChanges: Type.Tuple([Type.Object({ text: Type.String() })]),
});
const openedText = Type.Object({
  textDocument: Type.Object({ text: Type.String() }),
});
// Each line with ERROR is an error and each line with WARN a warning, so a test sets diagnostics through the text.
function errorLines(value: unknown): object[] {
  const text = Value.Check(openedText, value)
    ? value.textDocument.text
    : Value.Check(changedText, value)
      ? value.contentChanges[0].text
      : "";
  return text.split("\n").flatMap((line, index) => {
    if (line.includes("ERROR")) {
      const error = finding(2322);
      error.range.start.line = index;
      error.range.end.line = index;
      return [error];
    }
    if (line.includes("WARN")) return [{ ...finding(2322), severity: 2 }];
    return [];
  });
}
function reportedFindings(value: unknown): object[] {
  if (
    [
      "error-lines",
      "slow-error-lines",
      "push-on-change",
      "format-errors",
      "rename-errors",
      "rename-file-errors",
    ].includes(mode ?? "") ||
    codeActionModes.has(mode)
  )
    return errorLines(value);
  if (
    mode === "rename-diverging" &&
    Value.Check(openedText, value) &&
    value.textDocument.text.startsWith("\n")
  )
    return [finding(2322)];
  const code = reportedCodes.get(mode);
  return code === undefined ? [] : [finding(code)];
}
// Modes whose publication carries the document version, so an empty list proves a clean file, and the code each mode reports.
const versionedModes = new Set<string | undefined>([
  "caller-push",
  "caller-silent-change",
  "caller-context",
  "caller-body",
  "caller-marker",
  "caller-batched",
  "caller-large",
  "versioned",
  "rename-responsive",
  "rename-errors",
  "rename-changes",
  "rename-versioned",
  "rename-file",
  "rename-file-null",
  "format",
  "format-race",
  "rename-file-errors",
  "pull-empty-reopen-versioned",
  "error-lines",
  "format-errors",
  ...codeActionModes,
  "slow-error-lines",
  "push-on-change",
  "push-disk-race",
  "string-code",
  "pull-withdrawn",
  "pull-and-push",
  "pull-duplicate",
  "pull-error",
  "pull-cancel-always",
]);
const reportedCodes = new Map<string | undefined, number | string>([
  ["versioned", 2322],
  ["encoded-uri", 2322],
  ["string-code", "reportMissingImports"],
  ["pull-withdrawn", 2322],
  ["pull-and-push", 2322],
  ["pull-duplicate", 2322],
  ["pull-error", 2322],
  ["pull-cancel-always", 2322],
  ["pull-empty-reopen", 2322],
  ["pull-empty-reopen-versioned", 2322],
]);
// Modes that never publish; their diagnostics come only from pull.
const silentModes = new Set<string | undefined>([
  "silent",
  "pull-progress-restart",
  "pull-progress-open-late",
  "pull-progress-clean",
  "pull-empty-publish-clean",
  "pull-refresh-then-push",
  "pull-refresh-findings-then-push",
  "pull-progress-chatter",
  "publish-other-file",
  "publish-fifos",
  "publish-many",
  "publish-repeat",
  "publish-past-limit",
  "publish-kept-past-limit",
  "pull-static",
  "pull-dynamic",
  "pull-late-registration",
  "pull-empty-then-push",
  "pull-empty-then-refresh",
  "pull-clean",
  "pull-cancel-once",
  "code-actions-silent",
  "pull-progress-then-push",
  "pull-progress-forever",
  "pull-progress-forever-cancel",
]);
// Pull modes that hold a work-done token open after an empty pull, as rust-analyzer does while it analyses.
const progressPullModes = new Set<string | undefined>([
  "pull-progress-then-push",
  "pull-progress-forever",
  "pull-progress-forever-cancel",
]);
const foreverProgressModes = new Set<string | undefined>([
  "pull-progress-forever",
  "pull-progress-forever-cancel",
]);
// Modes that register the pull method in reply to the first open, as basedpyright does.
const lateRegistrationModes = new Set<string | undefined>([
  "pull-late-registration",
  "pull-empty-then-push",
  "pull-empty-then-refresh",
  "pull-clean",
]);
// The most recently synchronized document, which workspace symbols answer with.
let synchronized: string | undefined;
// Documents that pull-empty-reopen has published for; a reopen stays silent, as rust-analyzer does.
const publishedUris = new Set<string>();
// pull-empty-reopen publishes only the first time a document opens.
function silent(uri: string, changed: boolean): boolean {
  if (mode === "pull-empty-reopen" || mode === "pull-empty-reopen-versioned") {
    if (publishedUris.has(uri)) return true;
    publishedUris.add(uri);
    return false;
  }
  return (
    mode === "caller-pull" ||
    silentModes.has(mode) ||
    (changed && (mode === "dedupe-empty" || mode === "caller-silent-change"))
  );
}
async function deferPublication(uri: string, changed: boolean) {
  if (mode === "push-disk-race") writeFileSync(fileURLToPath(uri), "ERROR\n");
  if (mode === "push-on-change" && !changed) {
    log(`pending diagnostics ${uri}`);
    return true;
  }
  if (mode === "slow-error-lines") {
    log(`pending diagnostics ${uri}`);
    await delay(1000);
  }
  return false;
}
// `changed` marks didChange; dedupe-empty stays silent for it, as cli.mjs:21942 does.
async function publishDiagnostics(value: unknown, changed: boolean) {
  if (!Value.Check(opened, value)) throw new Error("Invalid didOpen fixture message");
  const { uri, version } = value.textDocument;
  openVersions.set(uri, version);
  if (Value.Check(openedText, value)) openText.set(uri, value.textDocument.text);
  synchronized = uri;
  if (silent(uri, changed)) return;
  if (await deferPublication(uri, changed)) return;
  if (mode === "staged") {
    await connection.sendNotification("textDocument/publishDiagnostics", {
      uri,
      diagnostics: [],
    });
    await delay(30);
    await connection.sendNotification("textDocument/publishDiagnostics", {
      uri,
      diagnostics: [finding(2322)],
    });
    return;
  }
  await connection.sendNotification("textDocument/publishDiagnostics", {
    uri: mode === "encoded-uri" ? uri.replaceAll("@", "%40") : uri,
    ...(versionedModes.has(mode) || syncLog ? { version } : {}),
    diagnostics: callers ? callerFindings(uri) : reportedFindings(value),
  });
}
// Late loading starts on didOpen, as typescript-language-server does, so the first query precedes its first progress.
function startLateLoading() {
  setTimeout(() => {
    log("begin");
    void connection.sendNotification("$/progress", {
      token: "load",
      value: { kind: "begin", title: "Loading" },
    });
    setTimeout(() => {
      log(`end ${Date.now()}`);
      void connection.sendNotification("$/progress", {
        token: "load",
        value: { kind: "end" },
      });
    }, 400);
  }, 200);
}
// The token ends 1800 ms after open, past the client's quiet window, with a versioned error published first.
// The begin is written before the open's reply, so the client holds the token before any pull answer.
function startIndexing(uri: string, version: number) {
  void connection.sendRequest("window/workDoneProgress/create", {
    token: "index",
  });
  void connection.sendNotification("$/progress", {
    token: "index",
    value: { kind: "begin", title: "Indexing" },
  });
  if (foreverProgressModes.has(mode)) return;
  setTimeout(() => {
    void connection.sendNotification("textDocument/publishDiagnostics", {
      uri,
      version,
      diagnostics: [finding("E0308")],
    });
    void connection.sendNotification("$/progress", {
      token: "index",
      value: { kind: "end" },
    });
  }, 1800);
}
// Progress after the open reply: a token ends, a new one starts inside the quiet window, and the finding follows.
function publishAfterOpen(value: unknown) {
  if (!Value.Check(opened, value)) return;
  const { uri, version } = value.textDocument;
  if (mode === "pull-progress-restart") {
    void connection.sendNotification("$/progress", {
      token: "index",
      value: { kind: "begin", title: "Indexing" },
    });
    void connection.sendNotification("$/progress", {
      token: "index",
      value: { kind: "end" },
    });
    setTimeout(() => {
      void connection.sendNotification("$/progress", {
        token: "reindex",
        value: { kind: "begin", title: "Checking" },
      });
    }, 500);
    setTimeout(() => {
      void connection.sendNotification("textDocument/publishDiagnostics", {
        uri,
        version,
        diagnostics: [finding("E0308")],
      });
    }, 1500);
    setTimeout(() => {
      void connection.sendNotification("$/progress", {
        token: "reindex",
        value: { kind: "end" },
      });
    }, 1600);
  }
  if (mode === "pull-progress-open-late") {
    setTimeout(() => {
      void connection.sendNotification("$/progress", {
        token: "index",
        value: { kind: "begin", title: "Indexing" },
      });
    }, 300);
    setTimeout(() => {
      void connection.sendRequest("workspace/diagnostic/refresh");
    }, 1800);
    setTimeout(() => {
      log("idle");
      void connection.sendNotification("$/progress", {
        token: "index",
        value: { kind: "end" },
      });
    }, 2500);
  }
  if (mode === "pull-progress-clean") {
    void connection.sendNotification("$/progress", {
      token: "index",
      value: { kind: "begin", title: "Indexing" },
    });
    void connection.sendNotification("$/progress", {
      token: "index",
      value: { kind: "end" },
    });
  }
  publishAfterLoad(uri, version);
  if (mode === "pull-empty-publish-clean")
    setTimeout(() => {
      void connection.sendNotification("textDocument/publishDiagnostics", {
        uri,
        version,
        diagnostics: [],
      });
    }, 300);
}
// Files that a project check publishes for, without a version, while they are not open.
// The fifo test creates fifo0.ts to fifo7.ts as named pipes; outside.ts is a link out of the root.
const unopenedNames = new Map<string | undefined, string[]>([
  ["publish-other-file", ["other.ts"]],
  ["publish-fifos", Array.from({ length: 8 }, (_, index) => `fifo${index}.ts`)],
  ["publish-many", ["outside.ts", ...Array.from({ length: 200 }, (_, index) => `many${index}.ts`)]],
  ["publish-repeat", Array.from({ length: 200 }, () => "many0.ts")],
  [
    "publish-past-limit",
    ["other.ts", ...Array.from({ length: 128 }, (_, index) => `many${index}.ts`), "other.ts"],
  ],
  ["publish-kept-past-limit", ["other.ts"]],
]);
function publishUnopened(uri: string) {
  const names = unopenedNames.get(mode);
  if (names === undefined || publishedUris.has("unopened")) return;
  publishedUris.add("unopened");
  unopenedBase = uri;
  publishFindings(uri, names);
}
// publish-kept-past-limit publishes these at the hover, once the first publication of other.ts is kept.
const laterUnopenedNames = [
  ...Array.from({ length: 128 }, (_, index) => `many${index}.ts`),
  "other.ts",
];
let unopenedBase: string | undefined;
function publishFindings(uri: string, names: string[]) {
  for (const name of names)
    void connection.sendNotification("textDocument/publishDiagnostics", {
      uri: new URL(name, uri).href,
      diagnostics: [finding(2322)],
    });
}
// Activity of a server that loads its project after the open, as rust-analyzer does.
function publishAfterLoad(uri: string, version: number) {
  // A refresh while the server still loads, then the finding as a push.
  if (mode === "pull-refresh-then-push" || mode === "pull-refresh-findings-then-push") {
    setTimeout(() => {
      void connection.sendRequest("workspace/diagnostic/refresh");
    }, 200);
    setTimeout(() => {
      void connection.sendNotification("textDocument/publishDiagnostics", {
        uri,
        version,
        diagnostics: [finding(mode === "pull-refresh-then-push" ? "E0308" : 2322)],
      });
    }, 700);
  }
  publishUnopened(uri);
  // Progress reports without a begin keep arriving, so the server is never quiet and holds no token.
  if (mode === "pull-progress-chatter")
    setInterval(() => {
      for (let i = 0; i < 50; i++)
        void connection.sendNotification("$/progress", {
          token: "chatter",
          value: { kind: "report", message: "working" },
        });
    }, 200);
}
connection.onNotification("textDocument/didOpen", async (value: unknown) => {
  if (mode === "progress-late") startLateLoading();
  if (syncLog && Value.Check(opened, value)) log(`didOpen ${value.textDocument.version}`);
  if (progressPullModes.has(mode) && Value.Check(opened, value))
    startIndexing(value.textDocument.uri, value.textDocument.version);
  await publishDiagnostics(value, false);
  if (mode === "pull-empty-then-push" && Value.Check(opened, value)) {
    const { uri, version } = value.textDocument;
    setTimeout(() => {
      void connection.sendNotification("textDocument/publishDiagnostics", {
        uri,
        version,
        diagnostics: [finding(2322)],
      });
    }, 300);
  }
  publishAfterOpen(value);
  if (mode === "pull-empty-then-refresh")
    setTimeout(() => {
      void connection.sendRequest("workspace/diagnostic/refresh");
    }, 300);
  // Like basedpyright, the fixture registers the pull method in reply to the first open.
  if (lateRegistrationModes.has(mode))
    await connection.sendRequest("client/registerCapability", {
      registrations: [pullRegistration],
    });
});
connection.onNotification("textDocument/didChange", async (value: unknown) => {
  if (syncLog && Value.Check(opened, value)) log(`didChange ${value.textDocument.version}`);
  if (Value.Check(opened, value) && value.textDocument.uri.endsWith("/index.ts"))
    changedSource = true;
  if (mode === "push-on-change" && Value.Check(opened, value)) {
    // Deliver the withheld clean didOpen only after the replacement is in flight.
    const { uri } = value.textDocument;
    const version = openVersions.get(uri);
    if (version === undefined) throw new Error("Missing didOpen version");
    await connection.sendNotification("textDocument/publishDiagnostics", {
      uri,
      version,
      diagnostics: [],
    });
    log(`stale publication ${uri}`);
  }
  await publishDiagnostics(value, true);
});
connection.onNotification("textDocument/didClose", (value: unknown) => {
  if (Value.Check(Type.Object({ textDocument: Type.Object({ uri: Type.String() }) }), value))
    openVersions.delete(value.textDocument.uri);
  if (syncLog) log("didClose");
});
connection.onNotification("test/invalid-progress", async () => {
  await connection.sendNotification("$/progress", { token: true, value: {} });
});
connection.onNotification("test/fail", async () => {
  await connection.sendNotification("textDocument/publishDiagnostics", {});
});
// Codes the pull modes return; the other pull modes fail or return the same item.
const pulledCodes = new Map<string | undefined, number | string>([
  ["pull-static", "E0308"],
  ["pull-dynamic", "E0308"],
  ["pull-late-registration", "E0308"],
  ["pull-cancel-once", "E0308"],
  ["pull-and-push", "E0308"],
  ["pull-duplicate", 2322],
  ["pull-empty-then-refresh", "E0308"],
  ["pull-refresh-findings-then-push", "E0308"],
]);
// Modes whose first pull is empty; the finding is pulled after the refresh, and the check's finding comes as a push.
const firstPullEmptyModes = new Set<string | undefined>([
  "pull-empty-then-refresh",
  "pull-refresh-findings-then-push",
]);
let pulls = 0;
connection.onRequest("textDocument/diagnostic", (params: unknown): object => {
  if (!Value.Check(textDocumentUri, params)) throw new Error("Invalid pull fixture request");
  if (mode === "pull-truncated-sibling") {
    pulls++;
    return {
      kind: "full",
      items: pulls <= 2 ? [] : [{ ...finding(2322), message: "x".repeat(600) + pulls }],
    };
  }
  if (mode === "pull-incomplete-sibling") {
    pulls++;
    const count = pulls === 1 ? 0 : pulls === 2 ? 100 : 1;
    return {
      kind: "full",
      items: Array.from({ length: count }, (_, i) => finding(2322 + i)),
    };
  }
  if (mode === "caller-mixed") return { kind: "full", items: [] };
  if (mode === "caller-pull") {
    if (params.textDocument.uri.endsWith("/caller.ts")) log("checking caller");
    return { kind: "full", items: callerFindings(params.textDocument.uri) };
  }
  return pullReport(params.textDocument.uri);
});
function pullReport(uri: string) {
  if (mode === "pull-withdrawn") {
    // Queue the replacement after the pull response, for the same document version.
    setImmediate(() => {
      void connection.sendNotification("textDocument/publishDiagnostics", {
        uri,
        version: openVersions.get(uri),
        diagnostics: [],
      });
    });
  }
  pulls += 1;
  log("pull");
  if (mode === "pull-error") throw new rpc.ResponseError(-32603, "pull failed");
  if (
    mode === "pull-cancel-always" ||
    mode === "pull-progress-forever-cancel" ||
    (mode === "pull-cancel-once" && pulls === 1)
  )
    throw new rpc.ResponseError(-32802, "server cancelled the request");
  if (firstPullEmptyModes.has(mode) && pulls === 1) return { kind: "full", items: [] };
  const code = pulledCodes.get(mode);
  return { kind: "full", items: code === undefined ? [] : [finding(code)] };
}
// Each method is a standard server request; the fixture publishes the reply or error code for each.
const serverRequests = new Map<string, unknown>([
  ["window/workDoneProgress/create", { token: "t" }],
  ["client/registerCapability", { registrations: [] }],
  ["client/unregisterCapability", { unregisterations: [] }],
  ["workspace/configuration", { items: [{ section: "a" }, { section: "b" }] }],
  ["workspace/workspaceFolders", undefined],
  ["workspace/applyEdit", { edit: { changes: {} } }],
  ["window/showMessageRequest", { type: 3, message: "m" }],
  ["window/showDocument", { uri: "file:///doc.ts" }],
  ["workspace/semanticTokens/refresh", undefined],
  ["workspace/inlayHint/refresh", undefined],
  ["workspace/inlineValue/refresh", undefined],
  ["workspace/codeLens/refresh", undefined],
  ["workspace/diagnostic/refresh", undefined],
  ["test/unknown", undefined],
]);
connection.onNotification("test/server-requests", async () => {
  const replies: Record<string, unknown> = {};
  for (const [method, params] of serverRequests)
    replies[method] = await connection.sendRequest(method, params).then(
      (reply: unknown) => reply,
      (error: unknown) => ({
        error: error instanceof rpc.ResponseError ? error.code : "other",
      }),
    );
  await connection.sendNotification("textDocument/publishDiagnostics", {
    uri: "file:///server-requests",
    diagnostics: [],
    replies,
  });
});
connection.onNotification("workspace/didChangeConfiguration", (params: unknown) => {
  received.push({ method: "workspace/didChangeConfiguration", params });
});
connection.onNotification("test/wire", async () => {
  const configuration: unknown = await connection.sendRequest("workspace/configuration", {
    items: [{ section: "python.venv" }, { section: "python" }, { section: "missing" }, {}],
  });
  await connection.sendNotification("textDocument/publishDiagnostics", {
    uri: "file:///wire",
    diagnostics: [],
    wire: {
      initializationOptions,
      workspaceFolders,
      workspaceFoldersSupport,
      received,
      configuration,
    },
  });
});
connection.onNotification("test/unregister", async () => {
  await connection.sendRequest("client/unregisterCapability", {
    unregisterations: [pullRegistration],
  });
});
connection.onNotification("initialized", async () => {
  received.push({ method: "initialized" });
  // Exits once the handshake ends, so the first request meets a dead server.
  if (mode === "exit-after-init") process.exit(3);
  if (mode === "pull-dynamic" || mode === "pull-unregistered")
    await connection.sendRequest("client/registerCapability", {
      registrations: [pullRegistration],
    });
  if (mode === "bad-registration")
    await connection
      .sendRequest("client/registerCapability", { registrations: "bad" })
      .catch(() => log("rejected"));
  // Like basedpyright, the fixture exits when its refresh request is refused.
  if (mode === "diagnostic-refresh")
    await connection.sendRequest("workspace/diagnostic/refresh").then(
      () =>
        connection.sendNotification("textDocument/publishDiagnostics", {
          uri: "file:///refresh-answered",
          diagnostics: [],
        }),
      () => process.exit(1),
    );
});
const handshake = new Set([
  "handshake",
  "lingering-child",
  "slow-lingering-child",
  "mute-shutdown",
  "slow-shutdown",
  "stubborn-mute",
  "wrong-encoding",
]);
if (mode !== undefined && handshake.has(mode)) {
  connection.onRequest("shutdown", async () => {
    log("shutdown");
    if (mode === "mute-shutdown" || mode === "stubborn-mute") return new Promise<never>(() => {});
    if (mode === "slow-shutdown") await delay(500);
    return null;
  });
  connection.onNotification("exit", () => {
    log("exit");
    process.exit(0);
  });
}
connection.onClose(() => {
  if (!stubborn) process.exit(0);
});
connection.listen();
if (spawnLog === "--ready")
  await connection.sendNotification("textDocument/publishDiagnostics", {
    uri: "file:///fixture-ready",
    diagnostics: [],
  });
