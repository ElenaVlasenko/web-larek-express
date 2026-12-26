import { randomUUID } from 'crypto';
import { mkdir, open, unlink } from 'fs/promises';
import path from 'path';

const fileStore = (directory: string) => async (bytes: Uint8Array, extension: string) => {
  await mkdir(directory, { recursive: true });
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

export default fileStore;
