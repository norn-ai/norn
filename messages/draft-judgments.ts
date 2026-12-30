import { openDatabase } from '../store/sqlite.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

// What Bridge knows about the judgment of each draft that is made while the judgment is on (see Messages.hold): that it waits for one,
// what the judgment was, and the owner's correction of it. It lives in the database of the task core, in a table of its own, which only
// this class reads and writes; the task core knows nothing of it. A draft from before has no row.
//
// A draft is in one of these states:
//   judging  held, waiting for a judgment or for its time to run out
//   asking   the owner is to be asked (the judgment said so, or time ran out, or a direct send failed), but the card is not posted yet
//   asked    the card went to the owner
//   sent     the judgment sent it directly (the record card is in the thread)
export type JudgmentState = 'judging' | 'asking' | 'asked' | 'sent';
export type Judgment = { send: boolean; reason: string; dryRun: boolean; at: number };
export type DraftRow = {
  delivery: string;
  task: string;
  createdAt: number;
  state: JudgmentState;
  judgment: Judgment | null;
  correctedAt: number | null;
};

type Row = Record<string, any>;

const schema = `
create table if not exists draft_judgments(
  delivery text primary key,
  task text not null,
  created_at integer not null,
  state text not null,
  send integer,
  reason text,
  dry_run integer,
  judged_at integer,
  corrected_at integer);
create index if not exists draft_judgments_state on draft_judgments(state);`;

function rowOf(r: Row): DraftRow {
  return {
    delivery: r.delivery,
    task: r.task,
    createdAt: r.created_at,
    state: r.state,
    judgment:
      r.judged_at === null ? null : { send: r.send === 1, reason: r.reason, dryRun: r.dry_run === 1, at: r.judged_at },
    correctedAt: r.corrected_at,
  };
}

export class Judgments {
  #db: DatabaseSync;
  // Opens the database at path, the one of the task core (':memory:' for tests). Both open the same file, and each of them writes in
  // one synchronous call, so they never hold it at the same time.
  constructor(path: string) {
    this.#db = openDatabase(path);
    this.#db.exec(schema);
  }
  close() {
    this.#db.close();
  }
  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params) as Row[];
  }
  #run(sql: string, ...params: SQLInputValue[]) {
    this.#db.prepare(sql).run(...params);
  }
  // Starts holding delivery of task, which was made at createdAt. A delivery that is held already stays as it is.
  hold(delivery: string, task: string, createdAt: number) {
    this.#run(
      'insert or ignore into draft_judgments(delivery,task,created_at,state) values(?,?,?,?)',
      delivery,
      task,
      createdAt,
      'judging',
    );
  }
  get(delivery: string): DraftRow | undefined {
    const rows = this.#all('select * from draft_judgments where delivery=?', delivery);
    return rows[0] && rowOf(rows[0]);
  }
  // The drafts in any of states, the oldest first.
  inStates(...states: JudgmentState[]): DraftRow[] {
    const marks = states.map(() => '?').join(',');
    return this.#all(
      `select * from draft_judgments where state in (${marks}) order by created_at, rowid`,
      ...states,
    ).map(rowOf);
  }
  // Records the judgment of a draft and the state it moves to.
  judge(delivery: string, judgment: Omit<Judgment, 'at'> & { at: number }, state: JudgmentState) {
    this.#run(
      'update draft_judgments set send=?,reason=?,dry_run=?,judged_at=?,state=? where delivery=?',
      judgment.send ? 1 : 0,
      judgment.reason,
      judgment.dryRun ? 1 : 0,
      judgment.at,
      state,
      delivery,
    );
  }
  setState(delivery: string, state: JudgmentState) {
    this.#run('update draft_judgments set state=? where delivery=?', state, delivery);
  }
  // Records that the owner said the draft should have been asked about; the first time counts.
  correct(delivery: string, at: number) {
    this.#run('update draft_judgments set corrected_at=? where delivery=? and corrected_at is null', at, delivery);
  }
}
