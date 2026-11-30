import { applyDiff } from '@openai/agents';
import { digest, snapshot, sourcePath } from './contracts.mjs';

const MAX_FILES = 24;
const MAX_FILE_BYTES = 48_000;
const MAX_WORKSPACE_BYTES = 180_000;

export function createWorkspace(initialFiles, onCheckpoint = async () => {}) {
  let files = snapshot(initialFiles);
  let revision = digest(files);
  let writing = false;

  return {
    current: () => ({ files: { ...files }, revision }),
    read(paths) {
      return { revision, paths: Object.keys(files), files: Object.fromEntries(
        paths.filter((path) => Object.hasOwn(files, path)).map((path) => [path, files[path]]),
      ) };
    },
    async patch(expectedRevision, operations, receipt) {
      if (writing || expectedRevision !== revision) return { status: 'conflict', revision };
      const updated = { ...files };
      for (const { action, path, content } of operations) {
        if (!sourcePath.test(path)) return { status: 'invalid_path', path };
        const exists = Object.hasOwn(updated, path);
        if (action === 'create' ? exists : !exists) return { status: 'invalid_operation', action, path };
        if (action === 'delete') {
          delete updated[path];
          continue;
        }
        if (Buffer.byteLength(content) > MAX_FILE_BYTES) return { status: 'file_limit', path };
        let nextContent = content;
        if (action === 'edit') {
          try { nextContent = applyDiff(updated[path], content); }
          catch { return { status: 'invalid_diff', path }; }
        }
        if (Buffer.byteLength(nextContent) > MAX_FILE_BYTES) return { status: 'file_limit', path };
        updated[path] = nextContent;
      }
      const next = snapshot(updated);
      if (Object.keys(next).length > MAX_FILES || Buffer.byteLength(JSON.stringify(next)) > MAX_WORKSPACE_BYTES) {
        return { status: 'workspace_limit' };
      }
      const nextRevision = digest(next);
      writing = true;
      try {
        await onCheckpoint({ files: next, revision: nextRevision, previousRevision: revision, ...receipt });
        files = next;
        revision = nextRevision;
        return { status: 'applied', revision, paths: Object.keys(files) };
      } finally {
        writing = false;
      }
    },
  };
}
