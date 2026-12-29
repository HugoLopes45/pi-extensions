import { constants, type BigIntStats } from "node:fs";

/** Read only, never through a final symlink, never waiting on a FIFO. Windows lacks both flags. */
export const openFlags =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Whether an open file is the regular file its checked path names now. */
export function isNamedFile(opened: BigIntStats, named: BigIntStats): boolean {
  return opened.isFile() && opened.dev === named.dev && opened.ino === named.ino;
}

/**
 * Whether a file has no hard link. One can give a denied file an innocent name, and nothing tells
 * where the other name is.
 */
export function hasOneName(named: BigIntStats): boolean {
  return named.nlink === 1n;
}

/** Whether an open file is the one its checked path names now, and has no other name. */
export function isOnlyName(opened: BigIntStats, named: BigIntStats): boolean {
  return isNamedFile(opened, named) && hasOneName(named);
}
