import { constants, type Stats } from 'fs';
import {
  type FileHandle, lstat, open, mkdir, unlink,
} from 'fs/promises';
import path from 'path';
import type { MoveImage } from '../use-cases/products';

const uploadName = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(?:png|jpe?g|gif|svg)$/;
const anchor = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;

const hasCode = (error: unknown, code: string) => (
  error instanceof Error && 'code' in error && error.code === code
);

// Pin each component before descending. Neither mkdir nor open follows a
// redirected parent, and the same handle serves reads and compensation.
const openDirectory = async (parent: FileHandle, segments: string[]): Promise<FileHandle> => {
  const [segment, ...rest] = segments;
  if (!segment) return parent;
  const target = path.join(anchor(parent), segment);
  let child;
  try {
    try {
      await mkdir(target);
    } catch (error: unknown) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    child = await open(target, constants.O_DIRECTORY + constants.O_NOFOLLOW);
  } finally {
    await parent.close();
  }
  return openDirectory(child, rest);
};

const readRegularFile = async (target: string) => {
  try {
    const file = await open(target, constants.O_NOFOLLOW + constants.O_NONBLOCK);
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.nlink !== 1) return null;
      return { bytes: await file.readFile(), stats };
    } finally {
      await file.close();
    }
  } catch (error: unknown) {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ELOOP')) return null;
    throw error;
  }
};

const matches = (current: Stats, expected: Stats) => (
  current.dev === expected.dev && current.ino === expected.ino
  && current.birthtimeMs === expected.birthtimeMs
);

const removeOwned = async (target: string, expected: Stats) => {
  const current = await lstat(target);
  if (!matches(current, expected)) throw new Error('Файл был заменён');
  await unlink(target);
};

const productImages = async (
  publicPath: string,
  temporary: FileHandle,
  busy: Set<string>,
) => {
  const directory = await openDirectory(await open('.', 'r'), ['public', ...publicPath.split('/')]);
  const prefix = `/${publicPath}/`;
  const nameOf = (url: string) => {
    const name = url.slice(prefix.length);
    return url.startsWith(prefix) && uploadName.test(name) ? name : null;
  };
  const read = async (url: string) => {
    const name = nameOf(url);
    if (!name || busy.has(name)) return null;
    const image = await readRegularFile(path.join(anchor(directory), name));
    return image?.bytes ?? null;
  };
  const move: MoveImage = async (url) => {
    const name = nameOf(url);
    if (!name || busy.has(name)) return null;
    busy.add(name);
    try {
      const source = path.join(anchor(temporary), name);
      const target = path.join(anchor(directory), name);
      const image = await readRegularFile(source);
      if (!image) return null;
      // Temp and public may live on different filesystems. Exclusive creation
      // reserves this URL without overwriting even a dangling symlink.
      const file = await open(target, 'wx').catch((error: unknown) => {
        if (hasCode(error, 'EEXIST')) return null;
        throw error;
      });
      if (!file) return null;
      const stats = await file.stat().catch(async (error: unknown) => {
        await file.close();
        throw error;
      });
      const undo = () => removeOwned(target, stats);
      try {
        try {
          await file.writeFile(image.bytes);
        } finally {
          await file.close();
        }
        if (!matches(await lstat(target), stats)) throw new Error('Изображение было заменено');
        await removeOwned(source, image.stats);
      } catch (error: unknown) {
        try {
          await undo();
        } catch (rollbackError: unknown) {
          throw new AggregateError([error, rollbackError], 'Ошибка переноса', { cause: error });
        }
        throw error;
      }
      return undo;
    } finally {
      busy.delete(name);
    }
  };
  return { move, read, close: () => directory.close() };
};

export default productImages;
