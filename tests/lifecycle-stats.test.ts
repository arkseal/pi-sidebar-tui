import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import piSidebar from "../index.ts";
import { SidebarStatsTracker } from "../stats.ts";

function setup(t: test.TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "sidebar-lifecycle-"));
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  const oldStats = process.env.PI_SIDEBAR_STATS_DIR;
  const oldDepth = process.env.PI_SUBAGENT_DEPTH;
  process.env.PI_CODING_AGENT_DIR = join(directory, "agent");
  process.env.PI_SIDEBAR_STATS_DIR = join(directory, "stats");
  process.env.PI_SUBAGENT_DEPTH = "0";
  let now = 0;
  let wall = 0;
  const restore: Array<() => void> = [];
  t.after(() => {
    for (const undo of restore.reverse()) undo();
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
    if (oldStats === undefined) delete process.env.PI_SIDEBAR_STATS_DIR; else process.env.PI_SIDEBAR_STATS_DIR = oldStats;
    if (oldDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH; else process.env.PI_SUBAGENT_DEPTH = oldDepth;
    rmSync(directory, { recursive: true, force: true });
  });
  // Plain descriptor replacement also works in Bun, whose node:test mock API
  // is not implemented. Restore prototype-backed methods without shadowing.
  const replace = (object: object, key: string, value: unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { configurable: true, writable: true, value });
    restore.push(() => { if (descriptor) Object.defineProperty(object, key, descriptor); else Reflect.deleteProperty(object, key); });
  };
  replace(performance, "now", () => now);
  replace(Date, "now", () => wall);
  const intervals: Array<{ callback: () => void; ms: number }> = [];
  replace(globalThis, "setInterval", (callback: () => void, ms: number) => {
    intervals.push({ callback, ms });
    return { unref() {} };
  });
  replace(globalThis, "clearInterval", () => {});
  return {
    directory, intervals,
    advance(ms: number) { now += ms; wall += ms; },
    stats: (sessionId = "test-session") => new SidebarStatsTracker({ sessionId, directory: join(directory, "stats") }).snapshot,
  };
}

function harness(directory: string, branch: any[] = [], hasUI = false, sessionId = "test-session", header?: object) {
  const handlers = new Map<string, ((event: any, ctx: any) => Promise<void>)[]>();
  const bus = new Map<string, (event: any) => void>();
  const writes: string[] = [];
  const terminal = { columns: 120, rows: 50, write: (data: string) => writes.push(data) };
  const tui = { terminal, mode: "fullscreen", doRender() { terminal.write("Main conversation"); }, requestRender() { this.doRender(); } };
  let widget: any;
  const pi = {
    on(type: string, callback: (event: any, ctx: any) => Promise<void>) {
      handlers.set(type, [...(handlers.get(type) ?? []), callback]);
    },
    registerCommand() {}, registerShortcut() {},
    getThinkingLevel: () => "off", getAllTools: () => [],
    events: {
      on(type: string, callback: (event: any) => void) { bus.set(type, callback); return () => { bus.delete(type); }; },
      emit(type: string, data: unknown) { bus.get(type)?.(data); },
    },
  };
  piSidebar(pi as any);
  const ctx = {
    hasUI, mode: hasUI ? "tui" : "json", cwd: directory,
    sessionManager: {
      getSessionName: () => null, getSessionId: () => sessionId, getBranch: () => branch,
      getSessionFile: () => join(directory, `${sessionId}.jsonl`), getHeader: () => header,
    },
    model: { id: "test", provider: "openai" },
    getContextUsage: () => ({ tokens: 0, percent: 0, contextWindow: 500_000 }),
    ui: {
      notify() {},
      setWidget(_id: string, factory: (tui: any, theme: any) => any) {
        widget = factory(tui, { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text });
      },
    },
  };
  const emit = async (type: string, event = {}) => {
    for (const callback of handlers.get(type) ?? []) await callback({ type, ...event }, ctx);
  };
  return { emit, bus, writes, tui, close: async () => { await emit("session_shutdown"); widget?.dispose(); } };
}

test("lifecycle: runtime and totals survive closing and reopening the same session", async t => {
  const s = setup(t);
  const h = harness(s.directory);
  await h.emit("session_start");
  s.advance(86_400_000);
  assert.equal(s.stats().activeRunMs, 0);
  await h.emit("agent_start"); await h.emit("turn_start"); await h.emit("message_start", { message: { role: "assistant" } });
  s.advance(5000);
  await h.emit("message_end", { message: { role: "assistant", usage: { input: 100, output: 20, cacheRead: 40, cacheWrite: 7, cost: { total: 0.123 } } } });
  await h.emit("turn_end"); await h.emit("agent_end");
  assert.equal(s.stats().activeRunMs, 5000);
  assert.equal(s.stats().lastTurnMs, 5000);
  s.advance(86_400_000);
  await h.close();
  const reopened = harness(s.directory);
  await reopened.emit("session_start");
  assert.equal(s.stats().activeRunMs, 5000);
  assert.equal(s.stats().tokensIn, 100);
  assert.equal(s.stats().cacheWrite, 7);
  assert.equal(s.stats().lastTps, 4);
  await reopened.emit("model_select", { model: { id: "different" } });
  assert.equal(s.stats().lastTps, 4);
  await reopened.emit("agent_start"); s.advance(3000); await reopened.emit("agent_end");
  await reopened.close();
  assert.equal(s.stats().activeRunMs, 8000);
});

test("lifecycle: resuming history seeds once, counts model turns, and never doubles cache writes", async t => {
  const s = setup(t);
  const branch = [
    { type: "message", message: { role: "user", content: "one user prompt" } },
    { type: "message", message: { role: "assistant", usage: { input: 100, cacheWrite: 7 } } },
    { type: "message", message: { role: "assistant", usage: { input: 40, cacheWrite: 2 } } },
  ];
  const h = harness(s.directory, branch);
  await h.emit("session_start"); await h.close();
  const reopened = harness(s.directory, branch);
  await reopened.emit("session_start"); await reopened.close();
  assert.equal(s.stats().tokensIn, 140);
  assert.equal(s.stats().cacheWrite, 9);
  assert.equal(s.stats().turnCount, 2);
  assert.equal(s.stats().activeRunMs, 0);
});

test("lifecycle: a new session does not inherit time or tokens, even in the same workspace", async t => {
  const s = setup(t);
  const a = harness(s.directory, [], false, "a");
  const b = harness(s.directory, [], false, "b");
  await a.emit("session_start"); await b.emit("session_start");
  await a.emit("agent_start");
  s.advance(3000);
  await a.emit("message_end", { message: { role: "assistant", usage: { input: 25, cacheRead: 15 } } });
  await a.emit("turn_end"); await a.emit("agent_end");
  b.bus.get("subagent:stats")!({ sessionId: "a", stats: { tokensIn: 90 } });
  b.bus.get("subagent:activity")!({ sessionId: "a", id: "child", active: true });
  await a.close();
  s.advance(5000);
  await b.close();
  assert.equal(s.stats("a").activeRunMs, 3000);
  assert.equal(s.stats("a").tokensIn, 25);
  assert.equal(s.stats("a").cacheRead, 15);
  assert.equal(s.stats("a").turnCount, 1);
  assert.equal(s.stats("b").activeRunMs, 0);
  assert.equal(s.stats("b").tokensIn, 0);
  assert.equal(s.stats("b").cacheRead, 0);
  assert.equal(s.stats("b").turnCount, 0);
});

test("lifecycle: a fork's history does not seed usage from the source session", async t => {
  const s = setup(t);
  const branch = [
    { type: "message", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "assistant", usage: { input: 100 } } },
    { type: "message", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", usage: { input: 40 } } },
  ];
  const h = harness(s.directory, branch, false, "fork", { parentSession: "source.jsonl", timestamp: "2026-01-01T00:00:01.000Z" });
  await h.emit("session_start", { reason: "resume" });
  await h.close();
  assert.equal(s.stats("fork").tokensIn, 40);
  assert.equal(s.stats("fork").turnCount, 1);
});

test("lifecycle: nested user prompts pause runtime and cannot restart it after abort", async t => {
  const s = setup(t);
  const h = harness(s.directory);
  await h.emit("session_start"); await h.emit("agent_start");
  s.advance(1000); await h.emit("ui_prompt_start"); await h.emit("ui_prompt_start");
  s.advance(20_000); await h.emit("ui_prompt_end");
  s.advance(20_000); await h.emit("ui_prompt_end");
  s.advance(5000); await h.emit("agent_end");
  s.advance(10_000); await h.emit("ui_prompt_end"); await h.emit("agent_settled");
  await h.close();
  assert.equal(s.stats().activeRunMs, 6000);
});

test("lifecycle: active checkpoints and shutdown flush partial runs", async t => {
  const s = setup(t);
  const h = harness(s.directory);
  await h.emit("session_start"); await h.emit("agent_start");
  s.advance(10_000);
  s.intervals.find(interval => interval.ms === 10_000)!.callback();
  assert.equal(s.stats().activeRunMs, 10_000);
  s.advance(2500); await h.close();
  assert.equal(s.stats().activeRunMs, 12_500);
});

test("lifecycle: parallel children count as one hour, including while the parent is idle or waiting on UI", async t => {
  const s = setup(t);
  const h = harness(s.directory);
  await h.emit("session_start"); await h.emit("agent_start");
  const activity = (id: string, active: boolean) => h.bus.get("subagent:activity")!({ sessionId: "test-session", id, active });
  activity("child-1", true); activity("child-2", true);
  s.advance(1000); await h.emit("ui_prompt_start");
  s.advance(1000); await h.emit("agent_end"); await h.emit("agent_settled");
  s.advance(8000);
  s.intervals.find(interval => interval.ms === 10_000)!.callback();
  assert.equal(s.stats().activeRunMs, 10_000);
  s.advance(3_590_000);
  activity("child-1", false); activity("child-2", false);
  assert.equal(s.stats().activeRunMs, 3_600_000);
  s.advance(50_000); await h.close();
  assert.equal(s.stats().activeRunMs, 3_600_000);
});

test("lifecycle: existing child activity can be replayed on attach without double counting", async t => {
  const s = setup(t);
  const h = harness(s.directory);
  h.bus.set("subagent:activity:request", ({ sessionId }) => {
    assert.equal(sessionId, "test-session");
    h.bus.get("subagent:activity")!({ sessionId, id: "running-child", active: true });
  });
  await h.emit("session_start");
  s.advance(2000);
  h.bus.get("subagent:activity")!({ sessionId: "test-session", id: "running-child", active: true });
  s.advance(3000);
  await h.close();
  assert.equal(s.stats().activeRunMs, 5000);
});

test("lifecycle: subagent usage persists without a terminal UI", async t => {
  const s = setup(t);
  const h = harness(s.directory);
  await h.emit("session_start");
  h.bus.get("subagent:stats")!({ stats: { tokensIn: 999 } }); // unscoped producers cannot be attributed
  h.bus.get("subagent:stats")!({ sessionId: "test-session", stats: { tokensIn: 300, tokensOut: 30, cacheRead: 20, cacheWrite: 8, cost: 0.05 } });
  await h.emit("message_end", { message: { role: "assistant", stopReason: "aborted", usage: { input: 10, output: 1, cost: { total: 0.01 } } } });
  await h.close();
  assert.equal(s.stats().tokensIn, 310);
  assert.equal(s.stats().tokensOut, 31);
  assert.equal(s.stats().cacheWrite, 8);
  assert.ok(Math.abs(s.stats().sessionCost - 0.06) < 1e-9);
  assert.equal(h.bus.size, 0);
});

test("lifecycle: a still-running child's reported usage is checkpointed and flushed on shutdown", async t => {
  const s = setup(t);
  const h = harness(s.directory);
  await h.emit("session_start");
  h.bus.get("subagent:activity")!({ sessionId: "test-session", id: "child", active: true });
  let observed = 10;
  h.bus.set("subagent:stats:flush", ({ sessionId }) => {
    h.bus.get("subagent:stats")!({ sessionId, stats: { tokensIn: observed } });
    observed = 0;
  });
  s.advance(10_000);
  s.intervals.find(interval => interval.ms === 10_000)!.callback();
  assert.equal(s.stats().tokensIn, 10);
  observed = 5;
  s.advance(2500);
  await h.close();
  assert.equal(s.stats().tokensIn, 15);
  assert.equal(s.stats().activeRunMs, 12_500);
});

test("lifecycle: child-agent processes do not persist usage a second time", async t => {
  const s = setup(t);
  process.env.PI_SUBAGENT_DEPTH = "1";
  const h = harness(s.directory);
  await h.emit("session_start"); await h.emit("agent_start");
  s.advance(3000);
  await h.emit("message_end", { message: { role: "assistant", usage: { input: 1000, output: 100 } } });
  await h.emit("turn_end"); await h.emit("agent_end"); await h.close();
  assert.equal(s.stats().tokensIn, 0);
  assert.equal(s.stats().activeRunMs, 0);
});

test("lifecycle: startup paints sidebar, and shutdown/reload restores terminal width", async t => {
  const s = setup(t);
  for (let i = 0; i < 2; i++) {
    const h = harness(s.directory, [], true);
    await h.emit("session_start");
    h.tui.doRender();
    assert.ok(h.writes.join("").includes("Session"));
    assert.ok(h.writes.join("").includes("All-time"));
    assert.equal(h.tui.terminal.columns, 74);
    await h.close();
    assert.equal(h.tui.terminal.columns, 120);
  }
});

test("lifecycle: sidebar repaints during thinking and tool argument streams, including sparse output", async t => {
  const s = setup(t);
  const h = harness(s.directory, [], true);
  const callbacks: (() => void)[] = [];
  t.mock.method(globalThis, "setTimeout", (callback: () => void) => { callbacks.push(callback); });
  function paint(expected: string) {
    assert.equal(callbacks.length, 1);
    h.writes.length = 0;
    callbacks.shift()!();
    assert.ok(h.writes.join("").includes(expected), h.writes.join(""));
  }

  await h.emit("session_start");
  h.tui.doRender();
  await h.emit("agent_start");
  const message = { role: "assistant", content: [] };
  await h.emit("message_start", { message });
  const chunk = (type: string, delta: string) =>
    h.emit("message_update", { message, assistantMessageEvent: { type, delta } });

  s.advance(5000);
  await chunk("thinking_delta", "abcd");
  s.advance(4000);
  await chunk("thinking_delta", "abcd");
  paint("~0.25 tok/s");

  s.advance(1000);
  await chunk("toolcall_delta", "a".repeat(120));
  s.advance(1000);
  await chunk("toolcall_delta", "a".repeat(120));
  s.advance(1000);
  await chunk("toolcall_delta", "a".repeat(120));
  paint("~30 tok/s");

  s.advance(5000);
  await h.emit("message_end", { message: { ...message, usage: { output: 91 } } });
  await h.emit("tool_execution_start", { toolName: "write" });
  s.advance(30_000);
  paint("13 tok/s");
  assert.equal(Math.round(s.stats().lastTps ?? 0), 13);
  await h.close();
});
