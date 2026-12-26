import { randomUUID } from 'crypto';
import { lstatSync, realpathSync } from 'fs';
import {
  lstat, mkdir, open, readdir, stat, unlink,
} from 'fs/promises';
import path from 'path';
import type { ListTempFiles, RemoveTempFile, TempFile } from '../use-cases/cleanup';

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

export type TempDirectoryAccess = {
  list: ListTempFiles;
  remove: RemoveTempFile;
  close: () => Promise<void>;
};

// The open handle pins the authorized directory inode, and /proc/self/fd
// resolves to that captured directory no matter how the temporary path is
// later renamed or replaced by a link, so scanning and unlinking traverse
// only the authorized directory, including when its parent changes. Both
// operations rebuild the anchor from the live descriptor, which also keeps
// the handle itself out of garbage collection. This anchor exists on Linux
// only: when it is unavailable the whole startup fails instead of running
// deletions bound to a mutable path. Entries are still read via lstat, so
// symlinks inside are never followed or removed, and birthtime guards a
// file created moments ago with a reset mtime.
export const tempDirectoryAccess = async (
  directory: string,
  roots: string[],
): Promise<TempDirectoryAccess> => {
  assertPrivateDirectory(directory, roots);
  await mkdir(directory, { recursive: true });
  assertPrivateDirectory(directory, roots);
  const handle = await open(directory, 'r');
  const anchor = () => path.join('/proc/self/fd', String(handle.fd));
  try {
    await stat(anchor());
  } catch {
    await handle.close().catch(() => undefined);
    throw new Error('Очистка временного каталога работает только там, где доступен /proc/self/fd');
  }
  const list: ListTempFiles = async () => {
    const names = await readdir(anchor());
    const entries = await Promise.all(names.map(async (name): Promise<TempFile | null> => {
      if (isWriteInProgress(directory, name)) return null;
      try {
        const stats = await lstat(path.join(anchor(), name));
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
  const remove: RemoveTempFile = async (name) => {
    if (isWriteInProgress(directory, name)) throw new Error('Временный файл ещё записывается');
    try {
      await unlink(path.join(anchor(), name));
    } catch (error: unknown) {
      if (!isMissingError(error)) throw error;
    }
  };
  return { list, remove, close: () => handle.close() };
};

export default fileStore;
