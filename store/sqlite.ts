import { DatabaseSync } from 'node:sqlite';

// A short wait lets a writer on another connection finish without stalling the event loop for long.
// Reading or recovering a database before its format is accepted must leave its journal mode alone.
export function openDatabase(path: string, mode: 'shared' | 'readOnly' | 'preserve' = 'shared') {
  const db = new DatabaseSync(path, { readOnly: mode === 'readOnly' });
  try {
    db.exec('pragma busy_timeout=1000');
    if (mode === 'shared') db.exec('pragma journal_mode=wal');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
