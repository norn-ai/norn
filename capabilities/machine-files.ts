import type { Operations } from '../machines/operations.ts';
import type { ClientApi, TranscriptResult } from '../machines/link.ts';
import type { Machine } from '../machines/contracts.ts';

// What the control plane reads and writes on the machine of an agent besides its workspace (see agent-spec.ts): the images that a reply of
// the agent names, the attachments of the messages that it gets and their directory, and the transcript of its conversation. They are what
// a machine does for an agent, as preparing its workspace is, so the plugins reach them here rather than through the link, and the session
// layer keeps knowing only processes. Each goes through the client of the machine (see operations in machines/operations.ts) and rejects with the
// code client_offline while that client is offline.

// What reading a transcript names: the kind of agent, the id of its conversation, the directory it ran in and how many entries to read.
export type TranscriptParams = ClientApi['readTranscript']['params'];

export class MachineFiles {
  #ops: Pick<Operations, 'readImage' | 'storeFile' | 'removeDirectory' | 'readTranscript'>;

  constructor(ops: Pick<Operations, 'readImage' | 'storeFile' | 'removeDirectory' | 'readTranscript'>) {
    this.#ops = ops;
  }

  // The content of the file at path on machine m, which the client reads only when it is an image (see machines/read-image.ts).
  async readImage(m: Machine, path: string): Promise<Buffer> {
    const { body } = await this.#ops.readImage(m, path);
    return Buffer.from(body, 'base64');
  }

  // Writes body as <root>/<dir>/<name> on machine m and resolves to the absolute path of the file. root is a directory that Bridge owns
  // (see operations in machines/operations.ts); the caller removes dir later with removeDirectory.
  storeFile(m: Machine, root: string, dir: string, name: string, body: Uint8Array) {
    return this.#ops.storeFile(m, root, dir, name, body);
  }

  // Removes dir, a directory that storeFile made on machine m, with what it holds; one that is gone already is fine.
  removeDirectory(m: Machine, dir: string) {
    return this.#ops.removeDirectory(m, dir);
  }

  // The latest entries of the conversation that params names, read from its transcript file on machine m (see machines/transcript.ts).
  readTranscript(m: Machine, params: TranscriptParams, options?: { timeoutMs?: number }): Promise<TranscriptResult> {
    return this.#ops.readTranscript(m, params, options);
  }
}
