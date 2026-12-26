export type UploadFile = { bytes: Uint8Array; originalName: string; mimeType: string };

type Store = (bytes: Uint8Array, extension: string) => Promise<string>;

const extensions: Record<string, string> = {
  'image/png': '.png',
  'image/jpg': '.jpg',
  'image/jpeg': '.jpeg',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
};

export const uploadImage = async (file: UploadFile, store: Store) => {
  const extension = extensions[file.mimeType];
  if (!extension) return { ok: false as const };
  const name = await store(file.bytes, extension);
  return { ok: true as const, fileName: `/images/${name}`, originalName: file.originalName };
};
