import { randomUUID } from 'crypto';
import { lstatSync, realpathSync } from 'fs';
import {
  lstat, mkdir, open, readdir, unlink,
} from 'fs/promises';
import path from 'path';
import type { TempFile } from '../use-cases/cleanup';

const isMissingError = (error: unknown): boolean => (
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
);

// Absolute paths whose store write is still running; cleanup leaves them
// alone for the whole write and drops the protection afterwards.
const writesInProgress = new Set<string>();

const isWriteInProgress = (directory: string, name: string): boolean => (
  writesInProgress.has(path.join(directory, name))
);

// Resolve symlinks even when the final directory has not been created yet.
const resolveExisting = (directory: string): string => {
  let current = path.resolve(directory);
  const remainder: string[] = [];
  for (;;) {
    try {
      lstatSync(current);
      return path.join(realpathSync(current), ...remainder);
    } catch (error: unknown) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      // A dangling symlink must not be treated as a missing path component.
      try {
        lstatSync(current);
        throw error;
      } catch (statError: unknown) {
        if (statError === error) throw error;
        if (!(statError instanceof Error) || !('code' in statError) || statError.code !== 'ENOENT') {
          throw statError;
        }
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      remainder.unshift(path.basename(current));
      current = parent;
    }
  }
};

const contains = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return !relative
    || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};

// The startup verdict goes stale when the directory is later renamed or
// replaced by a link into the public catalog, so listing and deletion call
// this again right before acting and test containment in both directions
// against the current filesystem state.
export const assertPrivateDirectory = (directory: string, roots: string[]): void => {
  const target = resolveExisting(directory);
  roots.forEach((root) => {
    const resolved = resolveExisting(root);
    if (contains(resolved, target)) {
      throw new Error('Временный каталог не должен находиться в публичном каталоге');
    }
    if (contains(target, resolved)) {
      throw new Error('Временный каталог не должен содержать публичный каталог');
    }
  });
};

type Store = (bytes: Uint8Array, extension: string) => Promise<string>;

const fileStore = (directory: string, roots: string[] = []): Store => async (bytes, extension) => {
  assertPrivateDirectory(directory, roots);
  await mkdir(directory, { recursive: true });
  assertPrivateDirectory(directory, roots);
  const name = `${randomUUID()}${extension}`;
  const target = path.join(directory, name);
  writesInProgress.add(target);
  try {
    const file = await open(target, 'wx');
    try {
      await file.writeFile(bytes);
      await file.close();
    } catch (error: unknown) {
      await file.close().catch(() => undefined);
      await unlink(target).catch(() => undefined);
      throw error;
    }
  } finally {
    writesInProgress.delete(target);
  }
  return name;
};

// Symlinks are never followed or removed: a changedAt value always describes
// the entry inside the temporary directory itself, so cleanup cannot reach
// files outside it even when a link points to the public catalog.
// Birthtime guards a file that was just created but has an externally reset
// modification time: such a file is still fresh or being written.
export const listTempFiles = async (directory: string, roots: string[]): Promise<TempFile[]> => {
  assertPrivateDirectory(directory, roots);
  const names = await readdir(directory);
  const entries = await Promise.all(names.map(async (name): Promise<TempFile | null> => {
    if (isWriteInProgress(directory, name)) return null;
    try {
      const stats = await lstat(path.join(directory, name));
      return stats.isFile()
        ? { name, changedAt: Math.max(stats.birthtimeMs, stats.mtimeMs) }
        : null;
    } catch (error: unknown) {
      if (!isMissingError(error)) throw error;
      return null;
    }
  }));
  return entries.filter((entry): entry is TempFile => entry !== null);
};

export const removeTempFile = async (
  directory: string,
  name: string,
  roots: string[],
): Promise<void> => {
  assertPrivateDirectory(directory, roots);
  if (isWriteInProgress(directory, name)) throw new Error('Временный файл ещё записывается');
  try {
    await unlink(path.join(directory, name));
  } catch (error: unknown) {
    if (!isMissingError(error)) throw error;
  }
};

export default fileStore;
