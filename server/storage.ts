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
  topicsState,
  setProposal,
  clearProposal,
  replaceTopicProject,
  checkActiveConfig,
  checkActiveProject,
} from '../topics/storage.ts';
import { schedulesState } from '../schedules/storage.ts';
import { asksState } from '../asks/storage.ts';
import { skillsState } from '../skill-platform/storage.ts';

import { tasksState } from '../tasks/storage.ts';
import { TopicTasks } from '../tasks/task-topic.ts';

import { MessageCards, messagesState } from '../messages/cards.ts';
import { routes } from '../topics/task-routing.ts';
import { ownerChats } from '../topics/owner-chat.ts';
function initialState() {
  return {
    ...machinesState(),
    ...capabilitiesState(),
    ...feishuState(),
    ...topicsState(),
    ...tasksState(),
    ...messagesState(),
    ...schedulesState(),
    ...asksState(),
    ...skillsState(),
    logs: [] as Log[],
  };
}
export type State = ReturnType<typeof initialState> & { defaultAgentConfigId?: string };
function load(saved: Record<string, unknown>): State {
  const data: State = initialState();
  for (const key of Object.keys(data) as (keyof ReturnType<typeof initialState>)[]) {
    if (saved[key]) Object.assign(data, { [key]: saved[key] });
  }
  if (typeof saved.defaultAgentConfigId === 'string') data.defaultAgentConfigId = saved.defaultAgentConfigId;
  return data;
}
export class Store extends JsonStore<State> {
  constructor(dir: string) {
    super(dir, load);
  }
  readonly machines: import('../machines/storage.ts').Store = this.view(['machines', 'notices'], []);
  readonly capabilities: import('../capabilities/storage.ts').Store = {
    ...this.view(['projects', 'agentConfigs', 'defaultAgentConfigId'], ['machines', 'skills']),
    checkConfig: (id, change) => {
      checkConfig(this.feishu.data, id, change);
      if (change !== 'members') checkResidentConfig(this.feishu.data.bindings, id, change);
    },
    checkActiveConfig: (id) => checkActiveConfig(this.topics.data.topics, id),
    mergeProject: (from, to) => {
      replaceBindingProject(this.feishu.data.bindings, from, to);
      replaceTopicProject(this.topics.data.topics, from, to);
    },
    checkProject: (id) => {
      checkBindingProject(this.feishu.data.bindings, id);
      checkResidentProject(this.feishu.data.bindings, id);
      checkAppProject(this.feishu.data.apps, id);
      checkActiveProject(this.topics.data.topics, id);
    },
  };
  readonly feishu: import('../feishu/storage.ts').Store = this.view(['apps', 'bindings'], ['projects', 'agentConfigs']);
  readonly tasks: import('../tasks/storage.ts').Store = this.view(
    ['topicTasks'],
    ['projects', 'agentConfigs', 'machines'],
  );
  readonly links = new TopicTasks(this.tasks, (id) => this.data.topics.some((t) => t.id === id));
  readonly topics: import('../topics/storage.ts').Store = {
    links: this.links,
    draftTopic: (appId, ids) => this.messages.cards.draftTopic(appId, ids),
    forgetTopic: (id) => {
      this.messages.cards.forgetTopic(id);
      this.links.forgetTopic(id);
    },
    ...this.view(['topics'], ['machines', 'projects', 'agentConfigs', 'defaultAgentConfigId', 'apps', 'bindings']),
    addBinding: (fields, chat) => addBinding(this.feishu, fields, chat),
  };
  readonly schedules: import('../schedules/storage.ts').Store = {
    ...this.view(['schedules'], ['machines', 'projects', 'agentConfigs', 'defaultAgentConfigId', 'bindings', 'topics']),
    setProposal: (t, p) => setProposal(this.topics, t, p),
    clearProposal: (t, p) => clearProposal(this.topics, t, p),
  };
  readonly asks: import('../asks/storage.ts').Store = this.view(
    ['asks'],
    ['machines', 'projects', 'agentConfigs', 'defaultAgentConfigId', 'bindings'],
  );
  readonly skills: import('../skill-platform/storage.ts').Store = this.view(['skills'], ['machines']);
  readonly messages: import('../messages/storage.ts').Store = (() => {
    const view = this.view(['messageCards'], []);
    const ordered = () => routes(this.data.topics);
    return {
      ...view,
      links: this.links,
      cards: new MessageCards(view, ordered),
      routes: ordered,
      ownerChats: (app) => ownerChats(this.feishu.data.bindings, app),
    };
  })();
  readonly knowledge: import('../knowledge/storage.ts').Store = {
    ...this.view([], ['projects']),
    renameKnowledgeBase: (prev: string, next: string) => renameKnowledgeBase(this.capabilities, prev, next),
  };
}
