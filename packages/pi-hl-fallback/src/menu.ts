import {
  DynamicBorder,
  getSelectListTheme,
  getSettingsListTheme,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  fuzzyFilter,
  getKeybindings,
  Input,
  SelectList,
  SettingsList,
  wrapTextWithAnsi,
  type Component,
  type SettingItem,
} from "@earendil-works/pi-tui";
import { errorText } from "pi-hl-utils/errors";
import { nextCycleValue, ValueInput } from "pi-hl-utils/settings-menu";

import {
  isSettingKey,
  merge,
  PROVIDER,
  readLayer,
  saveLayer,
  SETTINGS,
  THINKING_LEVELS,
  writtenChains,
  type Config,
  type SettingKey,
} from "./config.ts";

interface MenuHost {
  /** The global file, the only one the menu writes. */
  path: string;
  /** The settings in effect, project file included. */
  config: () => Config;
  describe: () => string;
  /** Applies the file after a change. */
  reload: () => void;
}

interface Screen {
  title: string;
  lines: string[];
  error: string | undefined;
}

interface View {
  title: string;
  lines: string[];
  items: SettingItem[];
}

const ADD_CHAIN = "add-chain";
const ADD_MODEL = "add-model";
const DELETE_CHAIN = "delete-chain";
const LEVEL = "Thinking level: ";
const SELECTED_LEVEL = "the selected one";
const SETTING_KEYS = Object.keys(SETTINGS).filter(isSettingKey);
const LIST_KEYS = [
  "tui.select.up",
  "tui.select.down",
  "tui.select.confirm",
  "tui.select.cancel",
] as const;

/** Pi's settings look around one component. */
function framed(theme: Theme, { title, lines, error }: Screen, child: Component): Component {
  const border = new DynamicBorder((text) => theme.fg("border", text));
  const indented = (text: string, width: number) => wrapTextWithAnsi(` ${text}`, width);
  return {
    render: (width) => [
      ...border.render(width),
      ...indented(theme.fg("accent", theme.bold(title)), width),
      ...lines.flatMap((line) => indented(line, width)),
      "",
      ...child.render(width),
      ...(error ? indented(theme.fg("error", error), width) : []),
      ...border.render(width),
    ],
    handleInput: (data) => child.handleInput?.(data),
    invalidate: () => child.invalidate(),
  };
}

/** Shows rows and returns the chosen one, or undefined on Escape. */
function chooseRow(
  ctx: ExtensionContext,
  screen: Screen,
  items: SettingItem[],
  row: string | undefined,
): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
    const room = Math.max(5, tui.terminal.rows - screen.lines.length - 10);
    const list = new SettingsList(
      // A row reports a choice only when it has values to cycle through.
      items.map((item) => ({ ...item, values: [item.currentValue] })),
      Math.min(items.length, room),
      getSettingsListTheme(),
      (id) => done(id),
      () => done(undefined),
    );
    if (row) list.selectItem(row);
    return framed(theme, screen, list);
  });
}

/** Asks for text. `check` throws a message for the user, who can then correct it. */
function ask(
  ctx: ExtensionContext,
  title: string,
  hint: string,
  check: (text: string) => void,
): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((_tui, theme, _keys, done) => {
    const submit = (text: string) => {
      check(text);
      done(text);
    };
    const input = new ValueInput(title, hint, theme, submit, () => done(undefined));
    return framed(theme, { title: "Fallback", lines: [], error: undefined }, input);
  });
}

/** A list that filters as the user types. */
function pick(
  ctx: ExtensionContext,
  title: string,
  choices: string[],
): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((_tui, theme, _keys, done) => {
    const input = new Input({ placeholder: "type to search" });
    input.focused = true;
    const listFor = (query: string) => {
      const found = query ? fuzzyFilter(choices, query, (choice) => choice) : choices;
      const items = found.map((value) => ({ value, label: value }));
      const list = new SelectList(items, 10, getSelectListTheme());
      list.onSelect = (item) => done(item.value);
      list.onCancel = () => done(undefined);
      return list;
    };
    let list = listFor("");
    const picker: Component = {
      render: (width) => [...input.render(width), ...list.render(width)],
      handleInput(data) {
        if (LIST_KEYS.some((key) => getKeybindings().matches(data, key))) {
          list.handleInput(data);
          return;
        }
        input.handleInput(data);
        list = listFor(input.getValue());
      },
      invalidate() {
        input.invalidate();
        list.invalidate();
      },
    };
    return framed(theme, { title, lines: [], error: undefined }, picker);
  });
}

/** Every known model, then each provider with the id of the model before it. */
function modelChoices(ctx: ExtensionContext, previous: boolean): string[] {
  const all = ctx.modelRegistry.getAll().filter(({ provider }) => provider !== PROVIDER);
  const usable = new Set(ctx.modelRegistry.getAvailable());
  const models = [
    ...all.filter((model) => usable.has(model)),
    ...all.filter((m) => !usable.has(m)),
  ];
  const names = models.map(({ provider, id }) => `${provider}/${id}`);
  const providers = new Set(models.map(({ provider }) => `${provider}/*`));
  return previous ? [...names, ...providers] : names;
}

async function changeSetting(
  ctx: ExtensionContext,
  host: MenuHost,
  key: SettingKey,
): Promise<void> {
  const { values, accepts }: { values?: readonly unknown[]; accepts: string } = SETTINGS[key];
  const current = JSON.stringify(merge([readLayer(host.path)])[key]);
  if (values) {
    const next = nextCycleValue(
      values.map((value) => JSON.stringify(value)),
      current,
    );
    return saveLayer(host.path, { [key]: JSON.parse(next ?? current) });
  }
  const check = (text: string) => {
    if (!text.trim() || SETTINGS[key].parse(Number(text)) === undefined)
      throw new Error(`"${key}" must be ${accepts}`);
  };
  const text = await ask(ctx, `${key} (now ${current})`, accepts, check);
  if (text !== undefined) await saveLayer(host.path, { [key]: Number(text) });
}

function saveChain(host: MenuHost, name: string, models: string[] | undefined): Promise<void> {
  const chains = { ...writtenChains(readLayer(host.path)) };
  if (models) chains[name] = models;
  else delete chains[name];
  const left = Object.keys(chains).length > 0;
  return saveLayer(host.path, { chains: left ? chains : undefined });
}

/** Applies one action of a model row, or returns undefined to leave the chain as it is. */
function editModel(
  models: string[],
  index: number,
  action: string | undefined,
): string[] | undefined {
  const model = models[index];
  if (!action || model === undefined) return undefined;
  if (action === "Remove") return models.toSpliced(index, 1);
  if (action === "Move up") return models.toSpliced(index, 1).toSpliced(index - 1, 0, model);
  if (action === "Move down") return models.toSpliced(index, 1).toSpliced(index + 1, 0, model);
  const level = action.slice(LEVEL.length);
  const suffix = THINKING_LEVELS.find((item) => model.endsWith(`:${item}`));
  const bare = suffix ? model.slice(0, -suffix.length - 1) : model;
  return models.with(index, level === SELECTED_LEVEL ? bare : `${bare}:${level}`);
}

function modelActions(models: string[], index: number): string[] {
  return [
    ...(index > 0 ? ["Move up"] : []),
    ...(index < models.length - 1 ? ["Move down"] : []),
    ...(models.length > 1 ? ["Remove"] : []),
    ...[SELECTED_LEVEL, ...THINKING_LEVELS].map((level) => LEVEL + level),
  ];
}

/** Runs rows of one screen until Escape. A failed change stays on the screen as its error. */
async function rows(
  ctx: ExtensionContext,
  host: MenuHost,
  view: () => View | undefined,
  act: (row: string) => Promise<void>,
): Promise<void> {
  let row: string | undefined;
  let error: string | undefined;
  for (;;) {
    let shown: View | undefined;
    try {
      shown = view();
    } catch (cause) {
      // The file became invalid while the menu was open. The menu never overwrites it.
      ctx.ui.notify(errorText(cause), "error");
    }
    if (!shown) return;
    row = await chooseRow(ctx, { ...shown, error }, shown.items, row);
    if (!row) return;
    error = undefined;
    try {
      await act(row);
    } catch (cause) {
      error = errorText(cause);
    }
    host.reload();
  }
}

async function deleteChain(ctx: ExtensionContext, host: MenuHost, name: string): Promise<void> {
  if (ctx.model?.provider === PROVIDER && ctx.model.id === name)
    throw new Error("This session uses this chain: select another model first");
  if (await ctx.ui.confirm(`Delete fallback/${name}?`, "The models themselves stay available."))
    await saveChain(host, name, undefined);
}

function chainMenu(ctx: ExtensionContext, host: MenuHost, name: string): Promise<void> {
  const written = () => writtenChains(readLayer(host.path))[name];
  const view = () => {
    const models = written();
    if (!models) return undefined;
    const items = models.map((model, index) => ({
      id: String(index),
      label: `${index + 1}. ${model}`,
      currentValue: index === 0 ? "preferred" : "",
      description: "Move, remove or set the thinking level",
    }));
    items.push(
      {
        id: ADD_MODEL,
        label: "Add a model",
        currentValue: "",
        description: "Tried last",
      },
      {
        id: DELETE_CHAIN,
        label: "Delete this chain",
        currentValue: "",
        description: "",
      },
    );
    const lines = ["Models are tried from top to bottom. Escape goes back."];
    return { title: `fallback/${name}`, lines, items };
  };
  const act = async (row: string) => {
    if (row === DELETE_CHAIN) return deleteChain(ctx, host, name);
    const models = written() ?? [];
    if (row === ADD_MODEL) {
      const model = await pick(ctx, `Add to fallback/${name}`, modelChoices(ctx, true));
      if (model) await saveChain(host, name, [...models, model]);
      return;
    }
    const index = Number(row);
    const action = await pick(ctx, models[index] ?? "", modelActions(models, index));
    const edited = editModel(models, index, action);
    if (edited) await saveChain(host, name, edited);
  };
  return rows(ctx, host, view, act);
}

async function addChain(ctx: ExtensionContext, host: MenuHost): Promise<void> {
  const taken = writtenChains(readLayer(host.path));
  const name = await ask(ctx, "Name of the new chain", "For example: main", (text) => {
    if (!/^[\w.-]+$/.test(text))
      throw new Error("Use letters, digits, dots, dashes or underscores");
    if (Object.hasOwn(taken, text)) throw new Error(`The chain ${text} already exists`);
  });
  if (!name) return;
  const model = await pick(ctx, `Preferred model of fallback/${name}`, modelChoices(ctx, false));
  if (!model) return;
  await saveChain(host, name, [model]);
  host.reload();
  await chainMenu(ctx, host, name);
}

function settingItem(key: SettingKey, own: Config, inEffect: Config): SettingItem {
  const value = String(own[key]);
  const project = own[key] === inEffect[key] ? "" : ` (this project: ${String(inEffect[key])})`;
  return {
    id: key,
    label: key,
    currentValue: value + project,
    description: SETTINGS[key].effect,
  };
}

/** Edits the global file with Pi's own components, one screen at a time. */
export function openMenu(ctx: ExtensionContext, host: MenuHost): Promise<void> {
  const view = () => {
    const layer = readLayer(host.path);
    const own = merge([layer]);
    const inEffect = host.config();
    const replaced = (name: string) =>
      JSON.stringify(own.chains.get(name)) !== JSON.stringify(inEffect.chains.get(name));
    const chains = Object.entries(writtenChains(layer)).map(([name, models]) => ({
      id: `chain:${name}`,
      label: `fallback/${name}`,
      currentValue: models.join(" > ") + (replaced(name) ? " (replaced by this project)" : ""),
      description: "Edit this chain",
    }));
    const add = { id: ADD_CHAIN, label: "Add a chain", currentValue: "" };
    const settings = SETTING_KEYS.map((key) => settingItem(key, own, inEffect));
    return {
      title: "Fallback",
      lines: host.describe().split("\n"),
      items: [...chains, add, ...settings],
    };
  };
  const act = (row: string) => {
    if (isSettingKey(row)) return changeSetting(ctx, host, row);
    if (row === ADD_CHAIN) return addChain(ctx, host);
    return chainMenu(ctx, host, row.slice("chain:".length));
  };
  return rows(ctx, host, view, act);
}
