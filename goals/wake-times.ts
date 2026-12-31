// When whoever is responsible for goals is woken. Everything here is a function of what is waiting and of the last wake, so that nothing
// about the timing has to be stored except when the last wake was and how long the next one waits.

const minute = 60000;
const hour = 60 * minute;
// Changes come in bursts: a burst is told once, when it stopped for this long.
const quiet = 2 * minute;
// One of the many goals of a resident is always changing, so a wake that is due waits for the quiet at most this long.
const patience = 10 * minute;
const longest = 4 * hour;

// at is when the last wake was taken, or the responsibility began while there was none (woken is false). The next wake waits twice interval,
// unless there is progress. failed says that the turn of the last wake did not get through.
export type Pace = {
  at: number;
  interval: number;
  woken: boolean;
  failed: boolean;
  reminders: number;
  overviewAt: number;
};
// The changes that nobody was told of yet: since when the first of them waits, when the last one came, and since when a new question to the
// owner is among them.
export type News = { first: number; last: number; asked?: number };
export type Work = 'none' | 'owner' | 'active';

const leadInterval = 10 * minute;
const residentInterval = 5 * minute;
// Pace.interval before the first wake and after progress. A lead waits twice as long already after its first wake, a resident once more as
// long as it always does at least.
export const firstInterval = { lead: leadInterval, resident: residentInterval / 2 };

// The wake of the lead of a goal that is due now, as its interval (see Pace), or nothing.
export function leadWake(
  pace: Pace,
  { news, progress, work }: { news?: News; progress: boolean; work: () => Work },
  now: number,
) {
  if (!news && pace.reminders >= 2 && !progress) return;
  if (news && now - news.last < quiet) return;
  const interval = progress || !pace.woken ? leadInterval : Math.min(pace.interval * 2, news ? hour : longest);
  if ((pace.woken || !news) && now - pace.at < interval) return;
  const left = work();
  if (left === 'owner' || (left === 'none' && !news)) return;
  return interval;
}

// The wake of a resident that is due now, with its interval (see Pace), or nothing. A new question to the owner does not wait for the
// interval. An agent that asks other sessions to go on can cause such questions itself, though, so once the wait is longer than an hour they
// wait an eighth of it as well. A failed turn also delays the next question or overview by an eighth of the wait.
export function residentWake(pace: Pace, { news, progress }: { news?: News; progress: boolean }, now: number) {
  const anew = progress || !pace.woken;
  const wait = anew ? residentInterval : Math.min(pace.interval * 2, longest);
  const interval = anew ? firstInterval.resident : wait;
  const soon = pace.failed || wait > hour ? wait / 8 : 0;
  const after = (ms: number) => (pace.woken ? pace.at + ms : 0);
  // An overview of a day on which nothing happened is no wake without progress.
  if (overviewDue(pace.overviewAt, now) && now >= after(soon))
    return { interval: news || progress ? interval : pace.interval, overview: true };
  if (!news) return;
  // Whichever comes first, so that questions which others follow as soon as they are answered do not start the patience anew.
  const dueForAll = Math.max(after(wait), news.first);
  const dueForQuestion = news.asked === undefined ? Infinity : Math.max(after(soon), news.asked);
  const due = Math.min(dueForAll, dueForQuestion);
  if (now < due) return;
  if (now - news.last < quiet && now - due < patience) return;
  return { interval, overview: false };
}

// Night changes what the resident should tell the owner, not when it hears of changes.
export function atNight(now: number) {
  const hours = new Date(now).getHours();
  return hours < 9 || hours >= 22;
}

// Once a day from 10:00 on. A day on which the resident could not take it until the night has none.
function overviewDue(last: number, now: number) {
  const today = new Date(now).setHours(10, 0, 0, 0);
  return now >= today && last < today && !atNight(now);
}
