import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

import { isOnlyName, openFlags } from "./opened-file.js";

const fileName = "ONLOOKER.md";

/** Directories from the git root (or home) down to `cwd`; only `cwd` when neither contains it. */
function projectDirs(cwd: string): string[] {
  const home = homedir();
  const dirs: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    dirs.unshift(dir);
    if (existsSync(join(dir, ".git")) || dir === home) return dirs;
    if (dirname(dir) === dir) return [cwd];
  }
}

/** The text of a project guidance file, read from the same open file that the checks saw. */
function readProjectGuidance(path: string): string {
  const refuseLink = () => {
    if (realpathSync(path) !== path)
      throw new Error(`Onlooker guidance cannot follow project symlinks: ${path}`);
  };
  refuseLink();
  const file = openSync(path, openFlags);
  try {
    refuseLink();
    if (!isOnlyName(fstatSync(file, { bigint: true }), lstatSync(path, { bigint: true })))
      throw new Error(`Onlooker guidance must be a regular file without hard links: ${path}`);
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}

/** Onlooker-only review guidance, user level first, then outer to inner project directories. */
export function onlookerGuidance(cwd: string, agentDir: string): string[] {
  const candidates = [
    { path: join(agentDir, fileName), project: false },
    ...projectDirs(cwd).flatMap((dir) => {
      const root = realpathSync(dir);
      return [fileName, join(CONFIG_DIR_NAME, fileName)].map((name) => ({
        path: join(root, name),
        project: true,
      }));
    }),
  ];
  return candidates
    .filter(({ path }) => existsSync(path))
    .map(({ path, project }) =>
      (project ? readProjectGuidance(path) : readFileSync(path, "utf8")).trim(),
    )
    .filter(Boolean)
    .map((text) => `Especially pay attention to:\n<attention>\n${text}\n</attention>`);
}
