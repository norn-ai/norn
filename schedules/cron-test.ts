import test from 'node:test';
import { parseCron, zone, next, previous, upcoming, when, phrase } from './cron.ts';
import { assert, at } from '../testing/fixtures.ts';
// Upcoming run times of a cron expression in time zone tz after the ISO time from, as wall times there.
const runsOf = (expression: string, tz: string, from: string, n: number) =>
  upcoming(parseCron(expression), tz, at(from), n).map((t) => when(t, tz));
test('a cron expression has five fields of numbers, ranges, steps, lists and English names; anything else is refused, naming the field', () => {
  for (const [expression, error] of [
    ['', /5 个字段/],
    ['* * * *', /5 个字段/],
    ['* * * * * *', /5 个字段/],
    ['@daily', /5 个字段/],
    ['60 * * * *', /分钟/],
    ['* 24 * * *', /小时/],
    ['* * 0 * *', /日期/],
    ['* * 32 * *', /日期/],
    ['* * * 13 *', /月份/],
    ['* * * * 8', /星期/],
    ['*/0 * * * *', /分钟/],
    ['5-1 * * * *', /分钟/],
    ['1,,2 * * * *', /分钟/],
    ['-1 * * * *', /分钟/],
    ['1.5 * * * *', /分钟/],
    ['* * * * fri-mon', /星期/],
    ['* * * foo *', /月份/],
    ['* * * * monday', /星期/],
    ['? * * * *', /分钟/],
    ['* * L * *', /日期/],
    ['* * * * 1#2', /星期/],
  ] satisfies [string, RegExp][])
    assert.throws(() => parseCron(expression), error, expression);
  // Lists, ranges with steps, a start with a step, and names in any case; 7 is Sunday like 0.
  assert.deepEqual(runsOf(' 0,30  9-17/4 * JAN,nov * ', 'Asia/Shanghai', '2026-11-06T10:00:00+08:00', 4), [
    '2026-11-06 13:00',
    '2026-11-06 13:30',
    '2026-11-06 17:00',
    '2026-11-06 17:30',
  ]);
  assert.deepEqual(runsOf('5/20 10 * * *', 'Asia/Shanghai', '2026-11-06T10:00:00+08:00', 4), [
    '2026-11-06 10:05',
    '2026-11-06 10:25',
    '2026-11-06 10:45',
    '2026-11-07 10:05',
  ]);
  assert.deepEqual(
    runsOf('0 12 * * 7', 'Asia/Shanghai', '2026-11-06T10:00:00+08:00', 1),
    runsOf('0 12 * * sun', 'Asia/Shanghai', '2026-11-06T10:00:00+08:00', 1),
  );
  assert.deepEqual(runsOf('0 12 * * 0', 'Asia/Shanghai', '2026-11-06T10:00:00+08:00', 1), ['2026-11-08 12:00']);
});
test('the runs of an expression are whole minutes of the wall clock of its time zone, strictly after the given time; day of month and day of week count either one when both are restricted, as in cron', () => {
  const sh = 'Asia/Shanghai',
    friday = '2026-11-06T10:00:00+08:00';
  assert.deepEqual(runsOf('30 9 * * 1-5', sh, friday, 3), ['2026-11-09 09:30', '2026-11-10 09:30', '2026-11-11 09:30']);
  assert.deepEqual(runsOf('0 18 * * MON-FRI', sh, friday, 2), ['2026-11-06 18:00', '2026-11-09 18:00']);
  // A run at the given minute is not after it; one later in the minute is.
  assert.deepEqual(runsOf('*/5 * * * *', sh, friday, 2), ['2026-11-06 10:05', '2026-11-06 10:10']);
  assert.deepEqual(runsOf('*/5 * * * *', sh, '2026-11-06T10:02:30+08:00', 1), ['2026-11-06 10:05']);
  assert.equal(next(parseCron('0 9 * * *'), 'UTC', at(friday)), at('2026-11-06T09:00:00Z'));
  assert.equal(next(parseCron('0 9 * * *'), sh, at(friday)), at('2026-11-07T09:00:00+08:00'));
  // The 1st or a Monday; with a * in day of month, only Mondays on the 1st, 11th, 21st or 31st.
  assert.deepEqual(runsOf('0 0 1 * 1', sh, '2026-11-24T12:00:00+08:00', 3), [
    '2026-11-30 00:00',
    '2026-12-01 00:00',
    '2026-12-07 00:00',
  ]);
  assert.deepEqual(runsOf('0 0 */10 * 1', sh, friday, 2), ['2026-12-21 00:00', '2027-01-11 00:00']);
  // February 29 comes years later; February 31 never does.
  assert.deepEqual(runsOf('0 0 29 2 *', sh, friday, 2), ['2028-02-29 00:00', '2032-02-29 00:00']);
  assert.deepEqual(runsOf('0 0 31 2 *', sh, friday, 3), []);
  assert.equal(next(parseCron('0 0 31 2 *'), sh, at(friday)), null);
  // The latest run strictly before a time.
  assert.equal(
    previous(parseCron('*/5 * * * *'), sh, at('2026-11-06T10:05:00+08:00')),
    at('2026-11-06T10:00:00+08:00'),
  );
  assert.equal(
    previous(parseCron('*/5 * * * *'), sh, at('2026-11-06T10:05:00.001+08:00')),
    at('2026-11-06T10:05:00+08:00'),
  );
  assert.equal(
    previous(parseCron('30 9 * * 1-5'), sh, at('2026-11-09T09:00:00+08:00')),
    at('2026-11-06T09:30:00+08:00'),
  );
  assert.equal(previous(parseCron('0 0 31 2 *'), sh, at(friday)), null);
});
test('a wall time that a daylight saving change skips has no run that day, and one that it repeats runs once, at its first occurrence', () => {
  const ny = 'America/New_York',
    daily = parseCron('30 2 * * *'),
    night = parseCron('30 1 * * *');
  // 2026-03-08 02:30 does not exist in New York.
  assert.deepEqual(runsOf('30 2 * * *', ny, '2026-03-07T03:00:00-05:00', 2), ['2026-03-09 02:30', '2026-03-10 02:30']);
  assert.equal(next(daily, ny, at('2026-03-07T03:00:00-05:00')), at('2026-03-09T02:30:00-04:00'));
  // 2026-11-01 01:30 happens at 05:30Z and again at 06:30Z.
  assert.equal(next(night, ny, at('2026-11-01T00:00:00-04:00')), at('2026-11-01T05:30:00Z'));
  assert.equal(next(night, ny, at('2026-11-01T05:30:00Z')), at('2026-11-02T06:30:00Z'));
  assert.equal(next(night, ny, at('2026-11-01T06:15:00Z')), at('2026-11-02T06:30:00Z'));
  assert.equal(previous(night, ny, at('2026-11-01T07:00:00Z')), at('2026-11-01T05:30:00Z'));
  // 2026-10-25 01:30 happens in London at 00:30Z and again at 01:30Z.
  assert.equal(next(night, 'Europe/London', at('2026-10-24T12:00:00Z')), at('2026-10-25T00:30:00Z'));
  assert.equal(next(night, 'Europe/London', at('2026-10-25T00:30:00Z')), at('2026-10-26T01:30:00Z'));
});
test('a time zone is an IANA name that Intl knows, kept in its canonical form; times are shown as wall times there', () => {
  assert.equal(zone('asia/shanghai'), 'Asia/Shanghai');
  assert.equal(zone('UTC'), 'UTC');
  for (const tz of ['', 'Mars/Base', undefined, 8]) assert.throws(() => zone(tz), /时区/, String(tz));
  assert.equal(when(at('2026-11-06T02:00:00Z'), 'Asia/Shanghai'), '2026-11-06 10:00');
  assert.equal(when(at('2026-11-06T02:00:00Z'), 'UTC'), '2026-11-06 02:00');
  // With the day of the week of that wall date: 2026-11-08 is a Sunday in Shanghai and still a Saturday in UTC.
  assert.equal(when(at('2026-11-07T16:30:00Z'), 'Asia/Shanghai', { weekday: true }), '2026-11-08 周日 00:30');
  assert.equal(when(at('2026-11-07T16:30:00Z'), 'UTC', { weekday: true }), '2026-11-07 周六 16:30');
});
test('an expression reads in plain words: the days, then the times of day or how often; what has no short form is listed field by field', () => {
  for (const [expression, words] of [
    ['30 9 * * 1-5', '每周一至周五 09:30'],
    ['0 9 * * *', '每天 09:00'],
    ['0 9,18 * * *', '每天 09:00、18:00'],
    ['0 18 * * MON-FRI', '每周一至周五 18:00'],
    ['0 9 * * 1,3,5', '每周一、周三、周五 09:00'],
    ['0 10 * * 6,0', '每周六、周日 10:00'],
    ['0 10 * * 7', '每周日 10:00'],
    ['0 0 1 * *', '每月 1 日 00:00'],
    ['0 9 1,15 * *', '每月 1、15 日 09:00'],
    ['0 9 1-10 * *', '每月 1 至 10 日 09:00'],
    ['0 0 1 1 *', '每年 1 月的 1 日 00:00'],
    ['0 0 29 2 *', '每年 2 月的 29 日 00:00'],
    ['0,30 9-17/4 * JAN,nov *', '每年 1、11 月的每天 09:00、09:30、13:00、13:30、17:00、17:30'],
    ['5/20 10 * * *', '每天 10:05、10:25、10:45'],
    // Day of month and day of week both restricted: either one, unless one of them starts with *, which makes it both.
    ['0 9 1 * 1', '每月 1 日和每周一 09:00'],
    ['0 0 */10 * 1', '每月 1、11、21、31 日中的周一 00:00'],
    ['0 0 1-31 * 1', '每天 00:00'],
    ['*/5 * * * *', '每 5 分钟'],
    ['2/5 * * * *', '每 5 分钟（每小时第 2 分钟起）'],
    ['*/15 9-17 * * 1-5', '每周一至周五 09:00 至 17:45 每 15 分钟'],
    ['0 * * * *', '每小时整点'],
    ['30 * * * *', '每小时第 30 分钟'],
    ['0 */2 * * *', '每 2 小时，从 00:00 起'],
    ['30 1/6 * * *', '每天 01:30、07:30、13:30、19:30'],
    ['0 9-17 * * *', '每天 09:00 至 17:00 每小时一次'],
    ['0 */5 * * *', '每天 00:00、05:00、10:00、15:00、20:00'],
    ['0 1,2,3,5,8,13,21 * * *', '每天 1 至 3、5、8、13、21 点的第 0 分钟'],
    ['0,20,40 8,12,16,20 * * *', '每天 8、12、16、20 点的第 0、20、40 分钟'],
  ])
    assert.equal(phrase(parseCron(expression)), words, expression);
});
