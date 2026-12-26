import { randomUUID } from 'crypto';
import { lstatSync, realpathSync, statSync } from 'fs';
import {
  lstat, mkdir, open, readdir, unlink,
} from 'fs/promises';
import path from 'path';
import productImages from './images';
import type { ListTempFiles, RemoveTempFile, TempFile } from '../use-cases/cleanup';
import type { Store } from '../use-cases/upload';

const isMissingError = (error: unknown): boolean => (
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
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

// Authorization of the temporary directory placement at startup and at the
// moment the directory handle is opened, in both containment directions.
// Runtime operations never re-check the mutable path: they are bound to the
// pinned handle instead, and the identity comparison at opening ties that
// handle to the directory this check authorized.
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

export type TempDirectoryAccess = {
  list: ListTempFiles;
  remove: RemoveTempFile;
  store: Store;
  images: (publicPath: string) => ReturnType<typeof productImages>;
  close: () => Promise<void>;
};

// One pinned access shared between upload storage and cleanup: the handle
// pins the authorized directory inode and /proc/self/fd resolves to that
// captured directory no matter how the temporary path is later renamed or
// replaced by a link, so writing, scanning and unlinking traverse only the
// authorized directory, including when its parent changes. The identity of
// the actually opened handle is compared with the directory captured right
// before opening, so a swap during startup refuses instead of pinning a
// foreign target. Both operations rebuild the anchor from the live
// descriptor, which also keeps the handle itself out of garbage collection.
// This anchor exists on Linux only: when it is unavailable, or when the
// opened identity does not match, the whole startup fails with the original
// error kept as cause. Deletion of the pinned directory fails new writes,
// so uploads can never silently land in a recreated directory that cleanup
// would never see. Entries are still read via lstat, so symlinks inside are
// never followed or removed, and birthtime guards a file created moments
// ago with a reset mtime.
export const tempDirectoryAccess = async (
  directory: string,
  roots: string[],
): Promise<TempDirectoryAccess> => {
  assertPrivateDirectory(directory, roots);
  await mkdir(directory, { recursive: true });
  const resolved = resolveExisting(directory);
  const authorized = statSync(resolved);
  assertPrivateDirectory(resolved, roots);
  const handle = await open(resolved, 'r');
  const anchor = () => path.join('/proc/self/fd', String(handle.fd));
  let opened: { dev: number; ino: number };
  try {
    opened = statSync(anchor());
  } catch (error: unknown) {
    await handle.close().catch(() => undefined);
    throw new Error('Очистка временного каталога работает только там, где доступен /proc/self/fd', {
      cause: error,
    });
  }
  if (opened.dev !== authorized.dev || opened.ino !== authorized.ino) {
    await handle.close().catch(() => undefined);
    throw new Error('Открытый каталог не совпадает с разрешённым временным каталогом');
  }
  // Names of writes and moves that are still running; cleanup leaves them alone
  // for the whole write and drops the protection afterwards.
  const busyFiles = new Set<string>();
  const list: ListTempFiles = async () => {
    const names = await readdir(anchor());
    const entries = await Promise.all(names.map(async (name): Promise<TempFile | null> => {
      if (busyFiles.has(name)) return null;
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
    if (busyFiles.has(name)) throw new Error('Временный файл ещё записывается');
    try {
      await unlink(path.join(anchor(), name));
    } catch (error: unknown) {
      if (!isMissingError(error)) throw error;
    }
  };
  const store: Store = async (bytes, extension) => {
    const name = `${randomUUID()}${extension}`;
    busyFiles.add(name);
    try {
      const file = await open(path.join(anchor(), name), 'wx');
      try {
        await file.writeFile(bytes);
        await file.close();
      } catch (error: unknown) {
        await file.close().catch(() => undefined);
        await unlink(path.join(anchor(), name)).catch(() => undefined);
        throw error;
      }
    } finally {
      busyFiles.delete(name);
    }
    return name;
  };
  return {
    list,
    remove,
    store,
    images: (publicPath) => productImages(publicPath, handle, busyFiles),
    close: () => handle.close(),
  };
};
