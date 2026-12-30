import type { Operations } from '../machines/operations.ts';
import type { ClientApi, TranscriptResult } from '../machines/link.ts';
import type { Machine } from '../machines/contracts.ts';
import { withoutNotes } from '../sessions/input-note.ts';

import { attachmentFolder, skillMark } from '../machines/machine.ts';
import type { Call } from '../machines/operations.ts';
export type { TranscriptEntry, TranscriptResult, SkillFiles } from '../machines/link.ts';

export const attachmentRoot = (cwd: string) => cwd.replace(/\/+$/, '') + '/' + attachmentFolder;
export const reservedSkillFile = (name: string) => name === skillMark;

export function skillFiles(call: Call) {
  return {
    placeSkills: (m: Machine, params: ClientApi['placeSkills']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'placeSkills', params, options),
    compareSkills: (m: Machine, params: ClientApi['compareSkills']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'compareSkills', params, options),
    stockSkill: (m: Machine, params: ClientApi['stockSkill']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'stockSkill', params, options),
    pruneSkills: (m: Machine, params: ClientApi['pruneSkills']['params'], options?: { timeoutMs?: number }) =>
      call(m, 'pruneSkills', params, options),
  };
}
export type SkillOperations = ReturnType<typeof skillFiles>;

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

  // Writes an attachment under the working directory of the agent and returns its absolute path.
  storeFile(m: Machine, cwd: string, dir: string, name: string, body: Uint8Array) {
    return this.#ops.storeFile(m, attachmentRoot(cwd), dir, name, body);
  }

  // Removes dir, a directory that storeFile made on machine m, with what it holds; one that is gone already is fine.
  removeDirectory(m: Machine, dir: string) {
    return this.#ops.removeDirectory(m, dir);
  }

  // The latest entries of the conversation that params names, read from its transcript file on machine m (see machines/transcript.ts). The
  // file holds what was typed, with the notes that norn put behind some inputs, which nobody said (see withNote). What the agent says stays
  // as it is, also when it repeats such a note.
  async readTranscript(
    m: Machine,
    params: TranscriptParams,
    options?: { timeoutMs?: number },
  ): Promise<TranscriptResult> {
    const read = await this.#ops.readTranscript(m, params, options);
    return {
      ...read,
      entries: read.entries.map((x) => (x.from === 'agent' ? x : { ...x, text: withoutNotes(x.text) })),
    };
  }
}
