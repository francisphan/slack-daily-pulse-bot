import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as schedule from 'node-schedule';

// The bot keeps its database in ../data next to its source, so each test runs a
// copy of src/ in a temporary folder and never touches a real database.

const ROOT = resolve(__dirname, '..');
const dirs: string[] = [];
let dir: string;

const member = (id: string) => ({
  name: `Test ${id}`,
  slack_id: id,
  manager_slack_id: 'UBOSS',
  role: 'Tester',
  question: 'How much?',
  input_type: 'percentage',
  target: null,
  target_label: null,
});

function writeConfigJson(...ids: string[]): void {
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      timezone: 'America/Argentina/Buenos_Aires',
      schedule: {
        daily_checkin_time: '17:00',
        first_followup_time: '09:00',
        followup_interval_hours: 2,
        max_followups_per_day: 3,
      },
      scorecard_channel_name: 'daily-scorecard',
      weekly_summary_day: 'monday',
      weekly_summary_time: '08:00',
      team: ids.map(member),
    })
  );
}

const load = (name: string) => require(join(dir, 'src', name));

// Start (or restart) the bot's data layer with freshly loaded modules.
function boot(): void {
  for (const file of Object.keys(require.cache)) {
    if (!file.startsWith(join(dir, 'src'))) continue;
    if (file.endsWith('db.ts')) require.cache[file]!.exports.getDb().close();
    delete require.cache[file];
  }
  load('db').initialize();
}

const teamIds = () => load('config').loadConfig().team.map((m: any) => m.slack_id);

// Submit a modal through the real handler; returns what the handler acked with.
async function submit(callbackId: string, view: object): Promise<any> {
  const views: Record<string, any> = {};
  const app = {
    command() {},
    action() {},
    view: (id: string, handler: any) => { views[id] = handler; },
  };
  load('commands').registerCommands(app);
  let acked: any;
  await views[callbackId]({
    ack: async (response: any) => { acked = response; },
    view,
    body: { user: { id: 'UADMIN' } },
  });
  return acked;
}

async function removeMember(id: string): Promise<void> {
  load('roles').addRole('UADMIN', 'admin', 'TEST');
  await submit('modal_remove_member', { private_metadata: String(teamIds().indexOf(id)) });
}

function submitSchedule(changes: Record<string, string>): Promise<any> {
  const v = {
    checkin: '17:00', followup: '09:00', interval: '2', max: '3', summary: '08:00',
    timezone: 'America/Argentina/Buenos_Aires', ...changes,
  };
  return submit('modal_edit_schedule', {
    state: {
      values: {
        checkin_time_block: { checkin_time_input: { value: v.checkin } },
        followup_time_block: { followup_time_input: { value: v.followup } },
        followup_interval_block: { followup_interval_input: { value: v.interval } },
        max_followups_block: { max_followups_input: { value: v.max } },
        summary_day_block: { summary_day_input: { selected_option: { value: 'monday' } } },
        summary_time_block: { summary_time_input: { value: v.summary } },
        timezone_block: { timezone_input: { value: v.timezone } },
      },
    },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pulse-bot-'));
  dirs.push(dir);
  cpSync(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  writeConfigJson('UA', 'UB');
  boot();
});

after(async () => {
  await schedule.gracefulShutdown();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// ── Edit Schedule ────────────────────────────────────────────────────

const rejected: [string, Record<string, string>, string][] = [
  ['a timezone that is not an IANA name', { timezone: 'Buenos Aires' }, 'timezone_block'],
  ['a misspelled timezone', { timezone: 'America/Buenos_Aire' }, 'timezone_block'],
  ['hour 25', { checkin: '25:00' }, 'checkin_time_block'],
  ['hour 24', { summary: '24:00' }, 'summary_time_block'],
  ['minute 75', { followup: '17:75' }, 'followup_time_block'],
  ['follow-ups that run past midnight', { followup: '17:00', interval: '4' }, 'followup_interval_block'],
  ['a negative interval that runs before midnight', { followup: '01:00', interval: '-2' }, 'followup_interval_block'],
];

for (const [what, changes, block] of rejected) {
  test(`Edit Schedule rejects ${what} and saves nothing`, async () => {
    const before = load('config').loadConfig();
    const acked = await submitSchedule(changes);
    assert.equal(acked?.response_action, 'errors');
    assert.deepEqual(Object.keys(acked.errors), [block]);
    assert.deepEqual(load('config').loadConfig(), before);
  });
}

test('Edit Schedule saves valid values and every job has a next run', async () => {
  const acked = await submitSchedule({
    checkin: '23:59', followup: '15:00', interval: '4', summary: '00:00', timezone: 'Europe/Madrid',
  });
  assert.equal(acked, undefined);
  assert.equal(load('config').loadConfig().timezone, 'Europe/Madrid');
  const jobs = Object.values(schedule.scheduledJobs);
  assert.equal(jobs.length, 5);
  for (const job of jobs) assert.ok(job.nextInvocation(), job.name);
});

test('Edit Schedule allows zero follow-ups', async () => {
  assert.equal(await submitSchedule({ followup: '01:00', max: '0' }), undefined);
  assert.equal(load('config').loadConfig().schedule.max_followups_per_day, 0);
});

// ── Team sync from config.json ───────────────────────────────────────

test('a removed member stays removed after restarts', async () => {
  await removeMember('UB');
  boot();
  boot();
  assert.deepEqual(teamIds(), ['UA']);
});

test('a member added to config.json is merged, without bringing back a removed one', async () => {
  await removeMember('UB');
  writeConfigJson('UA', 'UB', 'UC');
  boot();
  assert.deepEqual(teamIds(), ['UA', 'UC']);
  boot();
  assert.deepEqual(teamIds(), ['UA', 'UC']);
});

test('a removed member can return by leaving config.json and being added again', async () => {
  await removeMember('UB');
  writeConfigJson('UA');
  boot();
  writeConfigJson('UA', 'UB');
  boot();
  assert.deepEqual(teamIds(), ['UA', 'UB']);
});

test('first start on a database from before the sync list existed', async () => {
  load('followups').markCheckinSent(member('UB'), '2026-01-05');
  await removeMember('UB');
  load('db').getDb().prepare("DELETE FROM config WHERE key NOT IN ('app_config', 'paused')").run();
  writeConfigJson('UA', 'UB', 'UC');
  boot();
  // UB was already messaged, so it was removed; UC never was, so it is new.
  assert.deepEqual(teamIds(), ['UA', 'UC']);
  boot();
  assert.deepEqual(teamIds(), ['UA', 'UC']);
});
