import { randomUUID } from 'crypto';
import { constants, type Stats } from 'fs';
import {
  type FileHandle, link, lstat, open, mkdir, mkdtemp, rename, rmdir, unlink,
} from 'fs/promises';
import path from 'path';
import type { MoveImage, RemoveImage } from '../use-cases/products';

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

type ImageFile = { bytes: Buffer; stats: Stats };

const readRegularFile = async (target: string): Promise<ImageFile | null> => {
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

// A fresh 0700 directory on the same filesystem lets us claim a name atomically.
// Never recursively remove it: an entry we could not restore must survive.
const withPrivateSlot = async <T>(
  parent: FileHandle,
  action: (slot: string) => Promise<T>,
): Promise<T> => {
  const directory = await mkdtemp(path.join(anchor(parent), '.transfer-'));
  const handle = await open(directory, constants.O_DIRECTORY + constants.O_NOFOLLOW);
  try {
    return await action(path.join(anchor(handle), randomUUID()));
  } finally {
    await handle.close();
    await rmdir(directory).catch((error: unknown) => {
      if (!hasCode(error, 'ENOTEMPTY')) throw error;
    });
  }
};

const removeOwned = (parent: FileHandle, target: string, expected: Stats) => (
  withPrivateSlot(parent, async (slot) => {
    await rename(target, slot);
    try {
      if (!matches(await lstat(slot), expected)) throw new Error('Файл был заменён');
    } catch (error: unknown) {
      // link restores even a symlink without following it or replacing a new arrival.
      try {
        await link(slot, target);
        await unlink(slot);
      } catch (restoreError: unknown) {
        throw new AggregateError([error, restoreError], 'Ошибка восстановления', { cause: error });
      }
      throw error;
    }
    await unlink(slot);
  })
);

const prepareCopy = async (file: FileHandle, bytes: Buffer) => {
  try {
    await file.writeFile(bytes);
    return await file.stat();
  } finally {
    await file.close();
  }
};

const transferFile = async (
  directory: FileHandle,
  target: string,
  temporary: FileHandle,
  source: string,
  image: ImageFile,
  unpublished: Set<string>,
) => {
  let installed: Stats | undefined;
  try {
    await withPrivateSlot(directory, async (slot) => {
      const file = await open(slot, 'wx');
      try {
        const stats = await prepareCopy(file, image.bytes);
        // Only a complete, verified file can acquire the final name.
        try {
          await link(slot, target);
          // Until this point the staging link keeps nlink above one, so reads
          // cannot see the new copy. An occupied target never reaches this line.
          unpublished.add(target);
          installed = stats;
        } catch (error: unknown) {
          if (!hasCode(error, 'EEXIST')) throw error;
        }
      } finally {
        await unlink(slot);
      }
    });
    if (!installed) return null;
    if (!matches(await lstat(target), installed)) throw new Error('Изображение было заменено');
    await removeOwned(temporary, source, image.stats);
    return installed;
  } catch (error: unknown) {
    if (installed) {
      try {
        await removeOwned(directory, target, installed);
      } catch (rollbackError: unknown) {
        throw new AggregateError([error, rollbackError], 'Ошибка переноса', { cause: error });
      }
    }
    throw error;
  }
};

const productImages = async (
  publicPath: string,
  temporary: FileHandle,
  busy: Set<string>,
) => {
  const directory = await openDirectory(await open('.', 'r'), ['public', ...publicPath.split('/')]);
  // A busy temporary name may refer to a public image that must stay readable.
  const unpublished = new Set<string>();
  const prefix = `/${publicPath}/`;
  const nameOf = (url: string) => {
    const name = url.slice(prefix.length);
    return url.startsWith(prefix) && uploadName.test(name) ? name : null;
  };
  const read = async (url: string) => {
    const name = nameOf(url);
    if (!name) return null;
    const target = path.join(anchor(directory), name);
    if (unpublished.has(target)) return null;
    const image = await readRegularFile(target);
    return unpublished.has(target) ? null : image?.bytes ?? null;
  };
  const move: MoveImage = async (url) => {
    const name = nameOf(url);
    if (!name || busy.has(name)) return null;
    const target = path.join(anchor(directory), name);
    const release = () => {
      busy.delete(name);
      unpublished.delete(target);
    };
    busy.add(name);
    let pending = false;
    try {
      const source = path.join(anchor(temporary), name);
      const image = await readRegularFile(source);
      if (!image) return null;
      const expected = await transferFile(directory, target, temporary, source, image, unpublished);
      if (!expected) return null;
      pending = true;
      const rollback = async () => {
        try {
          await removeOwned(directory, target, expected);
        } finally {
          release();
        }
      };
      return { publish: release, rollback };
    } finally {
      if (!pending) release();
    }
  };
  // Only a regular uploaded file is removed, and only through the pinned
  // directory. The entry is claimed into a private slot and compared with the
  // identity seen first, so anything that arrived under the same name meanwhile
  // is put back untouched.
  const remove: RemoveImage = async (url) => {
    const name = nameOf(url);
    if (!name) return;
    const target = path.join(anchor(directory), name);
    try {
      const stats = await lstat(target);
      if (!stats.isFile()) return;
      await removeOwned(directory, target, stats);
    } catch (error: unknown) {
      // A file that disappeared on its way already meets the goal.
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  };
  return {
    move, read, remove, close: () => directory.close(),
  };
};

export default productImages;
