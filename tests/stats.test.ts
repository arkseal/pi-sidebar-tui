import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SidebarStatsTracker, emptySidebarStats, sidebarStatsDir } from "../stats.ts";

function setup(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "sidebar-stats-test-"));
  const directory = join(root, "stats");
  let now = 0;
  const open = (sessionId: string | null = "test-session", clock = () => now) =>
    new SidebarStatsTracker({ sessionId, directory, now: clock });
  const tracker = open();
  const sessionDirectory = () => join(directory, readdirSync(directory, { withFileTypes: true }).find(entry => entry.isDirectory())!.name);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, directory, sessionDirectory, open, tracker, advance: (ms: number) => { now += ms; }, setNow: (value: number) => { now = value; } };
}

test("stats: idle time does not accumulate", t => {
  const { tracker, advance } = setup(t);
  advance(60_000);
  assert.equal(tracker.snapshot.activeRunMs, 0);
  tracker.startRun();
  advance(5000);
  assert.equal(tracker.snapshot.activeRunMs, 5000);
  tracker.stopRun();
  advance(86_400_000);
  assert.equal(tracker.snapshot.activeRunMs, 5000);
  tracker.startRun();
  advance(2000);
  tracker.stopRun();
  assert.equal(tracker.snapshot.activeRunMs, 7000);
});

test("stats: duplicate start/stop and checkpoints never double count a run starting at zero", t => {
  const { tracker, advance } = setup(t);
  tracker.startRun();
  advance(1000);
  tracker.startRun();
  assert.equal(tracker.snapshot.activeRunMs, 1000);
  assert.equal(tracker.save(), true);
  assert.equal(tracker.save(), true);
  advance(2000);
  tracker.stopRun();
  tracker.stopRun();
  assert.equal(tracker.snapshot.activeRunMs, 3000);
});

test("stats: foreground pause leaves background timing active, with no overlap counted twice", t => {
  const { tracker, advance } = setup(t);
  tracker.startRun();
  advance(100);
  tracker.backgroundStart("job-a");
  advance(200);
  tracker.stopRun();
  tracker.backgroundStart("job-b");
  tracker.backgroundStart("job-b");
  advance(300);
  tracker.backgroundEnd("job-a");
  tracker.backgroundEnd("job-a");
  advance(400);
  assert.equal(tracker.snapshot.activeRunMs, 1000);
  tracker.startRun();
  tracker.backgroundEnd("job-b");
  advance(500);
  tracker.stopRun();
  advance(1000);
  assert.equal(tracker.snapshot.activeRunMs, 1500);
});

test("stats: a background job can start and finish while foreground is paused", t => {
  const { tracker, advance } = setup(t);
  tracker.startRun();
  advance(100);
  tracker.stopRun();
  advance(200);
  tracker.backgroundStart("job-a");
  advance(300);
  tracker.backgroundEnd("job-a");
  advance(400);
  assert.equal(tracker.snapshot.activeRunMs, 400);
  assert.equal(tracker.isRunning, false);
  tracker.startRun();
  advance(500);
  assert.equal(tracker.snapshot.activeRunMs, 900);
});

test("stats: stopAll checkpoints every source without leaving any timer open", t => {
  const { tracker, advance, open } = setup(t);
  assert.equal(tracker.isRunning, false);
  tracker.startRun();
  assert.equal(tracker.isRunning, true);
  tracker.backgroundStart("job-a");
  tracker.backgroundStart("job-b");
  tracker.stopRun();
  assert.equal(tracker.isRunning, true);
  advance(300);
  tracker.startRun();
  advance(200);
  tracker.stopAll();
  assert.equal(tracker.isRunning, false);
  advance(1000);
  tracker.backgroundEnd("job-a");
  tracker.stopAll();
  assert.equal(tracker.save(), true);
  assert.equal(open().snapshot.activeRunMs, 500);
});

test("stats: active checkpoints save foreground and background time without persisting open timers", t => {
  const { tracker, advance, sessionDirectory, open } = setup(t);
  tracker.startRun();
  advance(12_000);
  tracker.backgroundStart("job-a");
  tracker.stopRun();
  advance(345);
  tracker.save();
  const restarted = open(undefined, () => 1_000_000_000);
  assert.equal(restarted.snapshot.activeRunMs, 12_345);
  assert.equal(restarted.hasStoredStats, true);
  const directory = sessionDirectory();
  const raw = readFileSync(join(directory, readdirSync(directory)[0]), "utf8");
  assert.ok(!raw.includes("startedAt"));
  assert.ok(!raw.includes("job-a"));
  advance(655);
  tracker.backgroundEnd("job-a");
  tracker.save();
  assert.equal(open().snapshot.activeRunMs, 13_000);
});

test("stats: usage, cache writes, turns, speed and last duration survive restarts", t => {
  const { tracker, open } = setup(t);
  tracker.addUsage({ input: 100, output: 20, cacheRead: 40, cacheWrite: 7, cost: { total: 0.123 } });
  tracker.incrementTurns();
  tracker.setLastTps(80);
  tracker.setLastTurnMs(9000);
  tracker.save();
  const restarted = open();
  assert.deepEqual(restarted.snapshot, { ...emptySidebarStats(), tokensIn: 100, tokensOut: 20, cacheRead: 40, cacheWrite: 7, sessionCost: 0.123, turnCount: 1, lastTps: 80, lastTurnMs: 9000 });
  restarted.save();
  assert.deepEqual(open().snapshot, restarted.snapshot);
});

test("stats: session keys isolate totals and never inherit legacy global fragments", t => {
  const { directory, open } = setup(t);
  mkdirSync(directory);
  writeFileSync(join(directory, "legacy-global.json"), JSON.stringify({ version: 1, stats: { ...emptySidebarStats(), tokensIn: 999 } }));
  const first = open("../first/session.json");
  const second = open("second");
  assert.deepEqual(first.snapshot, emptySidebarStats());
  assert.equal(first.hasStoredStats, false);
  first.addUsage({ input: 10 });
  first.setLastTps(50);
  first.save();
  assert.deepEqual(second.snapshot, emptySidebarStats());
  assert.equal(second.hasStoredStats, false);
  second.addUsage({ input: 20 });
  second.save();
  assert.deepEqual(open("../first/session.json").snapshot, { ...emptySidebarStats(), tokensIn: 10, lastTps: 50 });
  assert.deepEqual(open("second").snapshot, { ...emptySidebarStats(), tokensIn: 20 });
  assert.deepEqual(open("new-session").snapshot, emptySidebarStats());
  assert.equal(readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).length, 2);
});

test("stats: ephemeral trackers keep checkpoints in memory without touching disk", t => {
  const { advance, directory, open } = setup(t);
  const ephemeral = open(null);
  ephemeral.addUsage({ input: 12 });
  ephemeral.backgroundStart("job-a");
  advance(200);
  assert.equal(ephemeral.save(), true);
  advance(300);
  ephemeral.backgroundEnd("job-a");
  assert.deepEqual(ephemeral.snapshot, { ...emptySidebarStats(), tokensIn: 12, activeRunMs: 500 });
  assert.equal(ephemeral.hasStoredStats, false);
  assert.deepEqual(open(null).snapshot, emptySidebarStats());
  assert.throws(() => readdirSync(directory), /ENOENT/);
});

test("stats: parallel writers keep independent contributions instead of overwriting totals", t => {
  const { tracker: a, open, sessionDirectory } = setup(t);
  const b = open();
  a.addUsage({ input: 10, cacheWrite: 3 });
  b.addUsage({ input: 20, cacheWrite: 4 });
  a.save(); b.save();
  a.addUsage({ input: 5 });
  a.save();
  const total = open().snapshot;
  assert.equal(total.tokensIn, 35);
  assert.equal(total.cacheWrite, 7);
  assert.equal(readdirSync(sessionDirectory()).filter(file => file.endsWith(".json")).length, 2);
});

test("stats: a new writer never saves loaded totals again", t => {
  const { tracker, open } = setup(t);
  tracker.addUsage({ input: 50 }); tracker.save();
  const b = open();
  b.addUsage({ input: 10 }); b.save();
  const c = open();
  c.save();
  assert.equal(open().snapshot.tokensIn, 60);
});

test("stats: empty writers and checkpoints do not erase last-run metrics", t => {
  const { tracker, open } = setup(t);
  tracker.setLastTps(99); tracker.setLastTurnMs(1200); tracker.save();
  const idle = open(); idle.save();
  const active = open();
  active.incrementTurns(); active.save();
  assert.equal(open().snapshot.lastTps, 99);
  assert.equal(open().snapshot.lastTurnMs, 1200);
  active.setLastTps(111); active.save();
  assert.equal(open().snapshot.lastTps, 111);
});

test("stats: history bootstrap is once only, including after restart", t => {
  const { tracker, open } = setup(t);
  const seed = { ...emptySidebarStats(), tokensIn: 100, cacheWrite: 5, turnCount: 2 };
  tracker.seed(seed); tracker.seed(seed); tracker.save();
  const restarted = open();
  restarted.seed(seed); restarted.save();
  assert.equal(open().snapshot.tokensIn, 100);
  assert.equal(restarted.snapshot.cacheWrite, 5);
});

test("stats: malformed fragments and abandoned temp files do not hide valid totals", t => {
  const { tracker, open, sessionDirectory } = setup(t);
  tracker.addUsage({ input: 42 }); tracker.save();
  const directory = sessionDirectory();
  writeFileSync(join(directory, "broken.json"), "{not json");
  writeFileSync(join(directory, "wrong-version.json"), JSON.stringify({ version: 9, stats: { ...emptySidebarStats(), tokensIn: 999 } }));
  writeFileSync(join(directory, "invalid.json"), JSON.stringify({ version: 1, stats: { ...emptySidebarStats(), tokensIn: -10 } }));
  writeFileSync(join(directory, "interrupted.json.tmp"), "{partial");
  const restored = open();
  assert.equal(restored.snapshot.tokensIn, 42);
  assert.equal(restored.hasStoredStats, true);
});

test("stats: write failures retain unsaved usage and runtime for retry", t => {
  const { tracker, directory, advance, open } = setup(t);
  writeFileSync(directory, "not a directory");
  tracker.addUsage({ input: 17 }); tracker.startRun(); advance(1000);
  assert.equal(tracker.save(), false);
  rmSync(directory);
  advance(2000);
  tracker.stopRun();
  assert.equal(tracker.save(), true);
  const restored = open();
  assert.equal(restored.snapshot.tokensIn, 17);
  assert.equal(restored.snapshot.activeRunMs, 3000);
});

test("stats: invalid numeric usage is ignored, snapshots cannot mutate stored state", t => {
  const { tracker } = setup(t);
  tracker.addUsage({ input: NaN, output: -1, cacheRead: Infinity, cacheWrite: 2, cost: { total: -5 } });
  tracker.setLastTps(NaN); tracker.setLastTurnMs(-1);
  const snapshot = tracker.snapshot;
  assert.deepEqual(snapshot, { ...emptySidebarStats(), cacheWrite: 2 });
  snapshot.cacheWrite = 999;
  assert.equal(tracker.snapshot.cacheWrite, 2);
});

test("stats: a backward clock never subtracts accumulated runtime", t => {
  const { tracker, setNow } = setup(t);
  setNow(100); tracker.startRun();
  setNow(1100); tracker.save();
  setNow(1000); tracker.stopRun();
  assert.equal(tracker.snapshot.activeRunMs, 1000);
});

test("stats: constructor does not create files or directories", t => {
  const { directory } = setup(t);
  assert.throws(() => readdirSync(directory), /ENOENT/);
  mkdirSync(directory);
  assert.equal(readdirSync(directory).length, 0);
});

test("stats: storage honors the agent directory and explicit override", t => {
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousStats = process.env.PI_SIDEBAR_STATS_DIR;
  t.after(() => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousStats === undefined) delete process.env.PI_SIDEBAR_STATS_DIR; else process.env.PI_SIDEBAR_STATS_DIR = previousStats;
  });
  delete process.env.PI_SIDEBAR_STATS_DIR;
  process.env.PI_CODING_AGENT_DIR = "/tmp/custom-agent";
  assert.equal(sidebarStatsDir(), "/tmp/custom-agent/sidebar-stats");
  process.env.PI_SIDEBAR_STATS_DIR = "/tmp/custom-stats";
  assert.equal(sidebarStatsDir(), "/tmp/custom-stats");
});
