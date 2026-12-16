import { attachmentsOf, promptOf, fileName, limits, label, reason } from '../feishu/attachments.ts';
import { attachmentFolder } from '../machines/machine.ts';
import { brief } from './notices.ts';
import { agentNameOf } from './agent-name.ts';
import type { Store } from '../store/core.ts';
import type { MachineFiles } from '../capabilities/machine-files.ts';
import type { App, Machine, Topic } from '../store/state.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Message } from './inbound.ts';

// Where the images and files of a topic go, under the working directory of its agent.
const attachmentRoot = (cwd: string) => cwd.replace(/\/+$/, '') + '/' + attachmentFolder;

export type AttachmentsDeps = {
  store: Store;
  download: Platforms['download'];
  storeFile: MachineFiles['storeFile'];
  removeDirectory: MachineFiles['removeDirectory'];
  target: (t: Topic) => Machine;
  update: (t: Topic, fields: Partial<Topic>) => void;
  notify: (a: App, t: Topic, text: string) => Promise<void>;
};

// Downloads Feishu message images and files into the topic's machine under <cwd>/.herdr-bridge/<topicId>/ and cleans up the directory when
// the topic ends or its binding is removed.
export class Attachments {
  declare private deps: AttachmentsDeps;

  constructor(deps: AttachmentsDeps) {
    this.deps = deps;
  }

  // Resolves to the prompt of message msg in topic t: each image and file of the message is downloaded and written, before the prompt, as
  // <cwd>/.herdr-bridge/<topic id>/<file name> on the topic's machine, and the prompt names it by its absolute path (see promptOf). The
  // topic records the directory for its clean-up (see clean). One that cannot be downloaded or written is named as failed, and the topic
  // gets one notice that lists them; the details are only logged. Never rejects.
  async attach(a: App, t: Topic, msg: Message, cwd: string | undefined) {
    const list = attachmentsOf(msg);
    for (const x of list) {
      let stage = '下载';
      try {
        const m = this.deps.target(t);
        if (!cwd) {
          stage = '写入';
          throw Error('Agent 的工作目录未知');
        }
        const { body, type } = await this.deps.download(a, msg.messageId, x, limits[x.type]);
        stage = '写入';
        const file = await this.deps.storeFile(m, attachmentRoot(cwd), t.id, fileName(msg.messageId, x, type), body),
          dir = file.slice(0, file.lastIndexOf('/'));
        if (t.attachmentDir !== dir) this.deps.update(t, { attachmentDir: dir });
        x.path = file;
      } catch (e) {
        x.reason = reason(x, stage, e);
        this.deps.store.log('附件', `${agentNameOf(t)}：${label(x)} ${x.reason}，${brief(e)}`, 'error');
      }
    }
    const failed = list.filter((x) => x.reason);
    if (failed.length)
      await this.deps.notify(a, t, '未能把附件交给 Agent：' + failed.map((x) => `${label(x)} ${x.reason}`).join('，'));
    return promptOf(msg, list);
  }

  // Removes the directory of topic t's attachments on its machine. Never rejects: a failure is only logged, and the record stays for
  // another try when the binding is removed.
  async clean(t: Topic) {
    const dir = t.attachmentDir;
    if (!dir) return;
    try {
      await this.deps.removeDirectory(this.deps.target(t), dir);
      if (t.attachmentDir === dir) {
        delete t.attachmentDir;
        this.deps.store.save();
      }
    } catch (e) {
      this.deps.store.log('附件', `${agentNameOf(t)}：未能删除附件目录，${brief(e)}`, 'error');
    }
  }
}
