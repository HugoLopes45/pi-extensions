import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Pi drops notices when it has no user interface. Standard output belongs to the answer. */
export function report(
  text: string,
  type: "error" | "warning" | "info",
  ctx: ExtensionContext,
): void {
  if (ctx.hasUI) ctx.ui.notify(text, type);
  else process.stderr.write(`${text}\n`);
}
