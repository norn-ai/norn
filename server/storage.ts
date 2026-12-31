import type { Fact, PluginJournal, Transfer } from '../plugin-host/journal.ts';
import { randomUUID } from 'node:crypto';
import { renameKnowledgeBase } from '../capabilities/projects.ts';
import { JsonStore } from '../store/core.ts';
import type { Log } from '../store/core.ts';
import { machinesState } from '../machines/storage.ts';
import { capabilitiesState } from '../capabilities/storage.ts';
import {
  feishuState,
  replaceBindingProject,
  checkConfig,
  checkBindingProject,
  checkAppProject,
} from '../feishu/storage.ts';
import { addBinding } from '../feishu/platform.ts';
import { checkResidentConfig, checkResidentProject } from '../topics/resident-settings.ts';
import {
  visibleTopics,
  topicsState,
  replaceTopicProject,
  checkActiveConfig,
  checkActiveProject,
} from '../topics/storage.ts';
import { schedulesState, scheduleSecretsState, ScheduleRouting } from '../schedules/storage.ts';
import { configRestriction } from '../capabilities/agent-configs.ts';
import { launchSettings } from '../capabilities/agent-spec.ts';
import type { SessionCaller, StartSpec } from '../sessions/session-types.ts';
import { pluginLabel as topicLabel } from '../topics/topics.ts';
import { pluginLabel as askLabel } from '../asks/asks.ts';
import { asksState } from '../asks/storage.ts';
import { skillsState } from '../skill-platform/storage.ts';

import { tasksState } from '../tasks/storage.ts';
import { TopicTasks } from '../tasks/task-topic.ts';
import { TaskRefs, taskRefsState } from '../tasks/task-refs.ts';

import { MessageCards, messagesState } from '../messages/cards.ts';
import { residentsState, Residents } from '../topics/resident-records.ts';
import { routes } from '../topics/task-routing.ts';
import { ownerChats } from '../feishu/owner-chat.ts';
function initialState() {
  return {
    ...machinesState(),
    ...capabilitiesState(),
    ...feishuState(),
    ...topicsState(),
    ...residentsState(),
    ...tasksState(),
    ...taskRefsState(),
    ...messagesState(),
    ...schedulesState(),
    ...scheduleSecretsState(),
    ...asksState(),
    ...skillsState(),
    pluginEvents: [] as Transfer[],
    logs: [] as Log[],
  };
}
export type State = ReturnType<typeof initialState> & { defaultAgentConfigId?: string };
function load(saved: Record<string, unknown>): State {
  const data: State = initialState();
  for (const key of Object.keys(data) as (keyof ReturnType<typeof initialState>)[]) {
    if (!Object.hasOwn(saved, key)) continue;
    if (!Array.isArray(saved[key])) throw Error('状态集合应为数组：' + key);
    Object.assign(data, { [key]: saved[key] });
  }
  if (typeof saved.defaultAgentConfigId === 'string') data.defaultAgentConfigId = saved.defaultAgentConfigId;
  return data;
}
export class Store extends JsonStore<State> {
  constructor(dir: string) {
    super(dir, load);
  }
  #journal?: PluginJournal;
  #retry?: NodeJS.Timeout;
  #waiting?: PromiseWithResolvers<void>;
  get pendingTransfer() {
    return this.#waiting?.promise;
  }

  connect(journal: PluginJournal) {
    this.#journal = journal;
    this.#flush();
  }

  // The next atomic rename commits the fact and the state together. A crash before the SQLite copy leaves
  // the batch in the file. Its last identifier makes replay harmless even after the event has been consumed.
  stage(event: Fact) {
    if (this.#journal?.subscriptions.size) this.data.pluginEvents.push({ id: randomUUID(), event });
  }

  override save(snapshot = this.data) {
    super.save(snapshot);
    this.#flush();
  }

  #flush(saved = this.data.pluginEvents.length) {
    if (!this.#journal || !saved) return;
    clearTimeout(this.#retry);
    // A later save supersedes this attempt. Between saves only the prefix covered by the last
    // successful rename may leave the outbox. The next host can replay it if we stop here.
    if (this.#journal.db.isOpen) {
      if (!this.#journal.transfer(this.data.pluginEvents.slice(0, saved))) {
        this.#waiting ??= Promise.withResolvers<void>();
        this.#retry = setTimeout(() => this.#flush(saved), 100).unref();
        return;
      }
      this.data.pluginEvents.splice(0, saved);
    }
    this.#waiting?.resolve();
    this.#waiting = undefined;
  }
  // Only ordinary topics and background asks follow their chosen configuration. Residents use configure themselves.
  restartSettings = ({ session, labels }: SessionCaller, machine: string, kind: StartSpec['kind']) => {
    let record;
    if (labels.plugin === topicLabel && !this.residents.has(labels.topic)) {
      record = this.data.topics.find((t) => t.id === labels.topic);
    } else if (labels.plugin === askLabel) {
      record = this.data.asks.find((a) => a.id === session);
    }
    if (!record?.agentConfigId) return;
    const config = this.data.agentConfigs.find((c) => c.id === record.agentConfigId);
    if (!config || config.machineId !== machine || config.kind !== kind) return;
    if (configRestriction(config, record.opener?.owner === false)) return;
    return launchSettings(config);
  };

  readonly machines: import('../machines/storage.ts').Store = this.view(['machines', 'notices'], []);
  readonly capabilities: import('../capabilities/storage.ts').Store = {
    ...this.view(['projects', 'agentConfigs', 'defaultAgentConfigId'], ['machines', 'skills']),
    checkConfig: (id, change) => {
      checkConfig(this.feishu.data, id, change);
      if (change !== 'members') checkResidentConfig(this.feishu.data.bindings, id, change);
    },
    checkActiveConfig: (id) => checkActiveConfig(visibleTopics(this.data), id),
    mergeProject: (from, to) => {
      replaceBindingProject(this.feishu.data.bindings, from, to);
      replaceBindingProject([...this.topics.pendingBindings], from, to);
      replaceTopicProject(this.topics.data.topics, from, to);
    },
    checkProject: (id) => {
      if ([...this.topics.pendingBindings].some((b) => b.defaultProjectId === id))
        throw Error('正在为这个项目创建会话绑定，请稍后再试');
      checkBindingProject(this.feishu.data.bindings, id);
      checkResidentProject(this.feishu.data.bindings, id);
      checkAppProject(this.feishu.data.apps, id);
      checkActiveProject(visibleTopics(this.data), id);
    },
  };
  readonly feishu: import('../feishu/storage.ts').Store = this.view(['apps', 'bindings'], ['projects', 'agentConfigs']);
  readonly tasks: import('../tasks/storage.ts').Store = this.view(
    ['topicTasks'],
    ['projects', 'agentConfigs', 'machines'],
  );
  readonly links = new TopicTasks(this.tasks, (id) => visibleTopics(this.data).some((t) => t.id === id));
  // The links that the tasks of topics and background asks hold (see AgentRefs), in a collection of their own.
  readonly taskRefs = new TaskRefs(this.view(['taskRefs'], []));
  readonly residents = new Residents(this.view(['residentSessions'], []));
  readonly topics: import('../topics/storage.ts').Store = {
    links: this.links,
    noticeTopic: (appId, ids) => this.schedules.routing.noticeTopic(appId, ids),
    residents: this.residents,
    draftTopic: (appId, ids) => this.messages.cards.draftTopic(appId, ids),
    forgetTopic: (id) => {
      this.messages.cards.forgetTopic(id);
      this.links.forgetTopic(id);
      this.taskRefs.forgetTopic(id);
      this.residents.forgetTopic(id);
      this.schedules.routing.forgetTopic(id);
    },
    ...this.view(
      ['topics', 'outageNotices'],
      ['machines', 'projects', 'agentConfigs', 'defaultAgentConfigId', 'apps', 'bindings'],
    ),
    pendingBindings: new Set(),
    addBinding: (fields, chat) => addBinding(this.feishu, fields, chat),
    ownerChats: (app) => ownerChats(this.feishu.data.bindings, app),
  };
  private ordered = () => routes(visibleTopics(this.data), this.residents);
  private binding = (id: string) => this.feishu.data.bindings.find((b) => b.id === id);
  readonly schedules: import('../schedules/storage.ts').Store = (() => {
    const view = this.view(
      ['schedules', 'scheduleProposals', 'scheduleNotices'],
      ['machines', 'projects', 'agentConfigs', 'defaultAgentConfigId'],
    );
    return {
      ...view,
      routes: this.ordered,
      binding: this.binding,
      ownerChats: (app) => ownerChats(this.feishu.data.bindings, app),
      isResident: (id) => this.residents.has(id),
      routing: new ScheduleRouting(view, this.ordered),
    };
  })();
  // The secrets of the event schedules, apart from their records, which the console lists (see scheduleSecretsState).
  readonly scheduleSecrets: import('../schedules/storage.ts').SecretStore = this.view(['scheduleSecrets'], []);
  readonly asks: import('../asks/storage.ts').Store = {
    ...this.view(['asks'], ['machines', 'projects', 'agentConfigs', 'defaultAgentConfigId']),
    binding: this.binding,
  };
  readonly skills: import('../skill-platform/storage.ts').Store = this.view(['skills'], ['machines']);
  readonly messages: import('../messages/storage.ts').Store = (() => {
    const view = this.view(['messageCards'], []);

    return {
      ...view,
      links: this.links,
      cards: new MessageCards(view, this.ordered),
      routes: this.ordered,
      ownerChats: (app) => ownerChats(this.feishu.data.bindings, app),
    };
  })();
  readonly knowledge: import('../knowledge/storage.ts').Store = {
    ...this.view([], ['projects']),
    renameKnowledgeBase: (prev: string, next: string) => renameKnowledgeBase(this.capabilities, prev, next),
  };
}
