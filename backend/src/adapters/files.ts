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

export const assertPrivateDirectory = (directory: string, roots: string[]): void => {
  const target = resolveExisting(directory);
  roots.forEach((root) => {
    const relative = path.relative(resolveExisting(root), target);
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..'
      && !path.isAbsolute(relative))) {
      throw new Error('Временный каталог не должен находиться в публичном каталоге');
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
  const file = await open(target, 'wx');
  try {
    await file.writeFile(bytes);
    await file.close();
  } catch (error: unknown) {
    await file.close().catch(() => undefined);
    await unlink(target).catch(() => undefined);
    throw error;
  }
  return name;
};

// Symlinks are never followed or removed: a changedAt value always describes
// the entry inside the temporary directory itself, so cleanup cannot reach
// files outside it even when a link points to the public catalog.
// Birthtime guards a file that was just created but has an externally reset
// modification time: such a file is still fresh or being written.
export const listTempFiles = async (directory: string): Promise<TempFile[]> => {
  const names = await readdir(directory);
  const entries = await Promise.all(names.map(async (name): Promise<TempFile | null> => {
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

export const removeTempFile = async (directory: string, name: string): Promise<void> => {
  try {
    await unlink(path.join(directory, name));
  } catch (error: unknown) {
    if (!isMissingError(error)) throw error;
  }
};

export default fileStore;
