export type TempFile = { name: string; changedAt: number };

// changedAt is the moment of the last known change, never earlier than the
// file creation; a file is stale when changedAt is not after the cutoff.
export type ListTempFiles = () => Promise<TempFile[]>;

// Must resolve even when the file has already disappeared, for example was
// moved to the public catalog while the cleanup was running. May reject for
// an entry that must not be unlinked right now, such as a file whose store
// write is still running or a directory that stopped looking private.
export type RemoveTempFile = (name: string) => Promise<void>;

export type CleanupReport = { removed: string[]; failed: string[] };

export const staleUploadNames = async (
  list: ListTempFiles,
  now: number,
  maxAgeSeconds: number,
): Promise<string[]> => {
  const cutoff = now - maxAgeSeconds * 1000;
  return (await list()).filter((file) => file.changedAt <= cutoff).map((file) => file.name);
};

export const removeStaleUploads = async (
  dependencies: { list: ListTempFiles; remove: RemoveTempFile },
  now: number,
  maxAgeSeconds: number,
): Promise<CleanupReport> => {
  const names = await staleUploadNames(dependencies.list, now, maxAgeSeconds);
  const outcomes = await Promise.all(names.map(async (name) => {
    try {
      await dependencies.remove(name);
      return { name, failed: false };
    } catch {
      return { name, failed: true };
    }
  }));
  return {
    removed: outcomes.filter((outcome) => !outcome.failed).map((outcome) => outcome.name),
    failed: outcomes.filter((outcome) => outcome.failed).map((outcome) => outcome.name),
  };
};
