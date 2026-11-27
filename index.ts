import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadSidebarSettings, saveSidebarSettings, MIN_TODOS_MAX, MAX_TODOS_MAX, MIN_SCROLL_SPEED, MAX_SCROLL_SPEED } from "./config.ts";
import type { TodoItem, SidebarContext, CtxSample } from "./types.ts";
import { parseTodos, reconstructTodosFromBranch } from "./parse-todos.ts";
import { renderSidebar } from "./sidebar.ts";
import { getWorkspaceData, invalidateWorkspaceCache } from "./workspace.ts";
import { SidebarCompositor } from "./compositor.ts";
import { getMcpServers, invalidateMcpCache } from "./mcp.ts";
import { loadCavemanConfig, resolveCavemanLevel, cavemanInterval, type CavemanConfig } from "./caveman.ts";
import { setPiTheme, resetPiTheme } from "./colors.ts";
import { setSidebarRenderCallback } from "./panels/registry.ts";
import { ScrollMomentum } from "./momentum.ts";
import { SidebarStatsTracker, emptySidebarStats } from "./stats.ts";

const TODO_TOOL_PATTERN = /todo/i;
const WRITE_TOOLS = new Set(["write", "edit", "bash", "computer"]);

const initialSettings = loadSidebarSettings();
let sidebarEnabled = initialSettings.enabled;
let sidebarWidth = initialSettings.width;
let todosMax = initialSettings.todosMax;
let scrollSpeed = initialSettings.scrollSpeed ?? 1;
let momentumEnabled = initialSettings.momentum ?? true;
let subagentsEnabled = initialSettings.subagents ?? true;
const CTX_SAMPLE_MAX = 10;
const TPS_WINDOW_MS = 2000;

function inferThinkingLevel(sm: any): string | null {
  try {
    const entries: any[] = sm.getBranch?.() ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.type === "thinking_level_change" && typeof e.thinkingLevel === "string") {
        return e.thinkingLevel;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

const FILLER_PREFIX = /^(can you |could you |please |i want you to |i'd like you to |i need you to |help me |i need to |let's |let us )+/i;
const METHOD_WRAPPER = /^(use|create|run|make|build|write|add|generate|implement|spawn|start)\s+(?:(?:a|an|the|some|my|one)\s+)?(?:\w+\s+){0,3}(?:to|that|which|for)\s+/i;

function summarizePrompt(raw: string): string {
  const firstLine = raw.split("\n").map(l => l.trim()).find(l => l.length > 0) ?? raw.trim();
  const noFiller = firstLine.replace(FILLER_PREFIX, "").trim();
  const noWrapper = noFiller.replace(METHOD_WRAPPER, "").trim();
  const title = noWrapper.charAt(0).toUpperCase() + noWrapper.slice(1);
  return title.slice(0, 60);
}

async function generateTitleWithModel(prompt: string, ctx: any, onTitle: (t: string) => void): Promise<void> {
  try {
    const registry = ctx.modelRegistry;
    if (!registry?.streamSimple) return;
    const modelDesc = ctx.model;
    if (!modelDesc) return;
    const fullModel = (registry.getAll() as any[]).find((m: any) => m.id === modelDesc.id);
    if (!fullModel) return;
    const context = {
      messages: [{
        role: "user" as const,
        content: `Write a 5-7 word task title for this request. Start with an action verb. No punctuation. Output only the title.\n\n${prompt.slice(0, 500)}`,
      }],
    };
    const stream = registry.streamSimple(fullModel, context, { maxTokens: 20, reasoning: "off" });
    const message = await (stream as any).result();
    const text = (message.content as any[]).find((c: any) => c.type === "text")?.text?.trim() ?? "";
    if (text.length > 0 && text.length <= 80) onTitle(text.slice(0, 60));
  } catch {
    // fallback already set
  }
}

function inferSessionTitle(sm: any): string | null {
  try {
    const entries: any[] = sm.getBranch?.() ?? [];
    for (const e of entries) {
      if (e?.type !== "message") continue;
      const msg = e.message;
      if (msg?.role !== "user") continue;
      const content = msg.content;
      const text = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.find((c: any) => c?.type === "text")?.text ?? ""
          : "";
      if (text.trim()) return summarizePrompt(text);
    }
  } catch {
    // ignore
  }
  return null;
}

export function applyScrollSpeed(tui: any, speed: number): void {
  if (tui && typeof speed === "number" && speed >= 1) {
    try {
      tui.wheelScrollLines = speed;
    } catch {
      // ignore
    }
  }
}

export function ensureFullscreenTuiMode(ctx: any): boolean {
  try {
    const sm = ctx?.settingsManager;
    if (sm && typeof sm.getTuiMode === "function" && sm.getTuiMode() !== "fullscreen") {
      sm.setTuiMode("fullscreen");
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export default function piSidebar(pi: ExtensionAPI) {
  let sessionManager: any = null;
  let sessionTitle: string | null = null;
  let todos: TodoItem[] = [];
  let currentModel: string | null = null;
  let thinkingLevel: string | null = null;
  let contextTokens: number | null = null;
  let contextPercent: number | null = null;
  let contextWindow: number | null = null;
  let statsTracker: SidebarStatsTracker | null = null;
  let activeTool: { name: string; startedAt: number } | null = null;
  let autoCompactEnabled: boolean | null = null;
  let modelProvider: string | null = null;
  let turnStartMs: number | null = null;
  let msgStartMs: number | null = null;
  let outputChars = 0;
  let firstOutputMs: number | null = null;
  let firstOutputChars = 0;
  let ctxSamples: CtxSample[] = [];
  let ctxSampleTurn = 0;
  let tpsSamples: { t: number; chars: number }[] = [];
  let sessionTimerHandle: ReturnType<typeof setInterval> | null = null;
  let unsubscribeMcpStatus: (() => void) | null = null;
  let unsubscribeSubagentStats: (() => void) | null = null;
  let unsubscribeSubagentActivity: (() => void) | null = null;
  let cavemanLevel: string | null = null;
  let cavemanFrame = 0;
  let cavemanTimer: ReturnType<typeof setInterval> | null = null;
  let cavemanCfg: CavemanConfig = { defaultLevel: "full", showStatus: true, present: false };
  let agentActive = false;
  let activityFrame = 0;
  let activityTimer: ReturnType<typeof setInterval> | null = null;

  function resetGeneration(): void {
    msgStartMs = null;
    firstOutputMs = null;
    firstOutputChars = 0;
    outputChars = 0;
    tpsSamples = [];
  }

  function getLiveTps(): number | null {
    const oldest = tpsSamples[0];
    const latest = tpsSamples.at(-1);
    if (!oldest || !latest || latest.t <= oldest.t) return null;
    const elapsed = performance.now() - oldest.t;
    return ((latest.chars - oldest.chars) / 4) / (elapsed / 1000);
  }

  function refreshCavemanLevel(): void {
    const branch = sessionManager?.getBranch?.() ?? [];
    cavemanLevel = resolveCavemanLevel(branch, cavemanCfg);
  }

  function buildSidebarContext(cwd: string | undefined): SidebarContext {
    const ws = getWorkspaceData(cwd);
    const stats = statsTracker?.snapshot ?? emptySidebarStats();
    return {
      sessionTitle,
      sessionId: sessionManager?.getSessionId?.() ?? null,
      todos,
      todosMax,
      branch: ws.branch,
      aheadCount: ws.aheadCount,
      untrackedCount: ws.untrackedCount,
      workspaceFiles: ws.files,
      cwd,
      model: currentModel,
      thinkingLevel,
      contextTokens,
      contextPercent,
      contextWindow,
      ...stats,
      activeTool,
      autoCompactEnabled,
      mcpServers: getMcpServers(pi.getAllTools?.()),
      modelProvider,
      cavemanLevel,
      cavemanFrame,
      agentActive,
      spinnerFrame: activityFrame,
      lastTps: msgStartMs === null ? stats.lastTps : null,
      liveTps: getLiveTps(),
      ctxSamples,
      showSubagents: subagentsEnabled,
    };
  }

  function recordCtxSample(tokens: number): void {
    const last = ctxSamples[ctxSamples.length - 1];
    if (last && last.turns === ctxSampleTurn) {
      last.tokens = tokens; // dedupe: one sample per turn
    } else {
      ctxSamples.push({ tokens, turns: ctxSampleTurn });
      if (ctxSamples.length > CTX_SAMPLE_MAX) ctxSamples.shift();
    }
  }

  function updateContextUsage(ctx: any): void {
    try {
      const usage = ctx.getContextUsage?.();
      if (usage) {
        contextTokens = typeof usage.tokens === "number" ? usage.tokens : null;
        contextPercent = typeof usage.percent === "number" ? usage.percent : null;
        const nextWindow = typeof usage.contextWindow === "number" ? usage.contextWindow : null;
        if (contextWindow !== nextWindow) ctxSamples = [];
        contextWindow = nextWindow;
        if (contextTokens !== null) recordCtxSample(contextTokens);
      }
      const model = ctx.model;
      if (model?.name) currentModel = model.name;
      else if (model?.id) currentModel = model.id;
      modelProvider = model?.provider ?? model?.backend ?? null;
    } catch {
      // ignore
    }
  }

  let currentCwd: string | undefined = process.cwd();
  let requestRender: (() => void) | null = null;
  let tuiRef: any = null;
  let compositorRef: SidebarCompositor | null = null;
  let momentumRef: ScrollMomentum | null = null;
  let uiPromptDepth = 0;
  let statsSaveWarningShown = false;

  const saveStats = (ctx: any) => {
    if (statsTracker && !statsTracker.save() && !statsSaveWarningShown) {
      statsSaveWarningShown = true;
      ctx.ui?.notify?.("Sidebar statistics could not be saved. Check the sidebar-stats directory permissions.", "warning");
    }
  };

  const stopCavemanAnim = () => {
    if (cavemanTimer) { clearInterval(cavemanTimer); cavemanTimer = null; }
    cavemanFrame = 0;
  };
  const startCavemanAnim = () => {
    stopCavemanAnim();
    if (cavemanLevel && cavemanLevel !== "off") {
      cavemanTimer = setInterval(() => {
        cavemanFrame++;
        requestRender?.();
      }, cavemanInterval(cavemanLevel));
      cavemanTimer.unref?.();
    }
  };
  const stopActivityAnim = () => {
    if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
    activityFrame = 0;
  };
  const startActivityAnim = () => {
    stopActivityAnim();
    activityTimer = setInterval(() => {
      activityFrame++;
      requestRender?.();
    }, 90);
    activityTimer.unref?.();
  };

  const setSidebarEnabled = (enabled: boolean, ctx: any) => {
    sidebarEnabled = enabled;
    saveSidebarSettings({ enabled: sidebarEnabled, width: sidebarWidth, todosMax, scrollSpeed, momentum: momentumEnabled, subagents: subagentsEnabled });

    if (!sidebarEnabled) {
      compositorRef?.dispose();
      compositorRef = null;
      momentumRef?.dispose();
      momentumRef = null;
    } else if (tuiRef && !compositorRef) {
      const comp = new SidebarCompositor(tuiRef, () => buildSidebarContext(currentCwd), sidebarWidth);
      comp.install();
      compositorRef = comp;
      applyScrollSpeed(tuiRef, scrollSpeed);
      if (!momentumRef) {
        const m = new ScrollMomentum(tuiRef, { enabled: momentumEnabled, baseSpeed: scrollSpeed }, () => compositorRef);
        m.install();
        momentumRef = m;
      } else {
        momentumRef.setCompositor(() => compositorRef);
      }
      requestRender?.();
    }

    if (sidebarEnabled) {
      const changed = ensureFullscreenTuiMode(ctx);
      if (changed && (ctx as any).mode === "tui") {
        (ctx as any).ui?.notify?.(
          "Sidebar persistent scrolling requires fullscreen TUI mode. Setting saved to fullscreen; restart session to activate.",
          "info"
        );
      }
    }

    (ctx as any).ui?.notify?.(
      `Sidebar ${sidebarEnabled ? "enabled" : "disabled"}`,
      "info"
    );
  };

  pi.on("session_start", async (event, ctx) => {
    sessionManager = ctx.sessionManager;
    const ownerSessionId = ctx.sessionManager.getSessionId?.();
    const persistent = !!ctx.sessionManager.getSessionFile?.();
    sessionTitle = ctx.sessionManager.getSessionName() ?? inferSessionTitle(ctx.sessionManager) ?? null;
    // Seed todos from session history so the panel is correct on resume/branch
    // (pi-todo stores a full snapshot in each `todo` tool result's details).
    todos = reconstructTodosFromBranch(sessionManager?.getBranch?.() ?? []);
    currentModel = null;
    thinkingLevel = null;
    contextTokens = null;
    contextPercent = null;
    contextWindow = null;
    ctxSamples = [];
    ctxSampleTurn = 0;
    agentActive = false;
    uiPromptDepth = 0;
    statsSaveWarningShown = false;
    // A child reports usage to the session that launched it.
    statsTracker = Number(process.env.PI_SUBAGENT_DEPTH ?? 0) > 0
      ? null : new SidebarStatsTracker({ sessionId: persistent ? ownerSessionId ?? null : null });
    cavemanCfg = loadCavemanConfig();
    refreshCavemanLevel();
    stopCavemanAnim();
    if (sessionTimerHandle) { clearInterval(sessionTimerHandle); sessionTimerHandle = null; }
    // Checkpoint active work, including non-TUI runs. No idle/offline time is saved.
    sessionTimerHandle = setInterval(() => {
      if (statsTracker?.isRunning) {
        if (ownerSessionId) pi.events?.emit?.("subagent:stats:flush", { sessionId: ownerSessionId });
        saveStats(ctx);
        requestRender?.();
      }
    }, 10_000);
    sessionTimerHandle.unref?.();
    activeTool = null;
    turnStartMs = null;
    resetGeneration();
    autoCompactEnabled = (ctx as any).settingsManager?.getCompactionSettings?.()?.enabled ?? null;
    // Bootstrap once from this session's history, including inactive branches.
    // Forked files contain earlier entries copied from the parent for context,
    // not work done in this session.
    if (statsTracker && !statsTracker.hasStoredStats) {
      const header = ctx.sessionManager.getHeader?.();
      const forkedAt = header?.parentSession ? Date.parse(header.timestamp) : null;
      const entries = event.reason === "fork" ? []
        : ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch?.() ?? [];
      for (const entry of entries) {
        if (forkedAt !== null && Date.parse(entry.timestamp) <= forkedAt) continue;
        if (entry.type !== "message" || entry.message.role !== "assistant") continue;
        statsTracker.addUsage(entry.message.usage ?? {});
        statsTracker.incrementTurns();
      }
    }
    saveStats(ctx);
    invalidateWorkspaceCache();
    currentCwd = (ctx as any).cwd;
    updateContextUsage(ctx);
    // Prefer live API; fall back to last thinking_level_change entry in history
    // Session history is authoritative for resumed sessions; fall back to live API
    thinkingLevel = inferThinkingLevel(ctx.sessionManager) ?? pi.getThinkingLevel?.() ?? null;

    // Track the work in the launching session, even with the sidebar hidden or
    // after the main agent has gone idle. Unscoped events cannot be attributed.
    unsubscribeSubagentStats?.();
    unsubscribeSubagentActivity?.();
    if (pi.events && ownerSessionId && statsTracker) {
      unsubscribeSubagentStats = pi.events.on("subagent:stats", (data: any) => {
        if (data?.sessionId !== ownerSessionId || !data.stats || !statsTracker) return;
        const st = data.stats;
        statsTracker.addUsage({
          input: st.tokensIn, output: st.tokensOut,
          cacheRead: st.cacheRead, cacheWrite: st.cacheWrite,
          cost: { total: st.cost },
        });
        saveStats(ctx);
        requestRender?.();
      });
      unsubscribeSubagentActivity = pi.events.on("subagent:activity", (data: any) => {
        if (data?.sessionId !== ownerSessionId || typeof data.id !== "string" || !statsTracker) return;
        if (data.active === true) statsTracker.backgroundStart(data.id);
        else if (data.active === false) statsTracker.backgroundEnd(data.id);
        else return;
        saveStats(ctx);
        requestRender?.();
      });
      pi.events.emit?.("subagent:activity:request", { sessionId: ownerSessionId });
    }

    const hasUI = (ctx as any).hasUI;
    if (!hasUI) return;

    const ui = (ctx as any).ui;
    let renderPending = false;

    const scheduleRender = () => {
      if (renderPending) return;
      renderPending = true;
      setTimeout(() => {
        renderPending = false;
        if (requestRender === scheduleRender) {
          if (compositorRef) {
            compositorRef.paint();
          } else {
            tuiRef?.requestRender();
          }
        }
      }, 16);
    };
    const myRender = scheduleRender;
    requestRender = myRender;
    setSidebarRenderCallback(myRender);

    // Keep MCP status live: the MCP adapter publishes a runtime snapshot on the
    // shared event bus whenever server state changes (enable/disable, connect,
    // fail, auth). Invalidate the file cache and repaint so the panel updates
    // directly instead of waiting for the next session.
    if (pi.events) {
      if (unsubscribeMcpStatus) { unsubscribeMcpStatus(); unsubscribeMcpStatus = null; }
      unsubscribeMcpStatus = pi.events.on("pi-mcp-adapter/status/v1", () => {
        invalidateMcpCache();
        requestRender?.();
      });
    }

    ui.setWidget("pi-sidebar", (tui: any, _theme: any) => {
      setPiTheme(_theme);
      tuiRef = tui;

      if (compositorRef) {
        compositorRef.dispose();
        compositorRef = null;
      }
      if (momentumRef) {
        momentumRef.dispose();
        momentumRef = null;
      }

      if (sidebarEnabled) {
        applyScrollSpeed(tui, scrollSpeed);
        const m = new ScrollMomentum(tui, { enabled: momentumEnabled, baseSpeed: scrollSpeed }, () => compositorRef);
        m.install();
        momentumRef = m;

        const comp = new SidebarCompositor(
          tui,
          () => buildSidebarContext(currentCwd),
          sidebarWidth,
        );
        comp.install();
        compositorRef = comp;

        if (tui?.mode === "regular") {
          const changed = ensureFullscreenTuiMode(ctx);
          if (changed) {
            (ctx as any).ui?.notify?.(
              "Sidebar persistent scrolling requires fullscreen TUI mode. Setting saved to fullscreen; restart session to activate.",
              "info"
            );
          }
        }
      }

      return {
        dispose() {
          if (requestRender === myRender) {
            requestRender = null;
            setSidebarRenderCallback(null);
          }
          compositorRef?.dispose();
          compositorRef = null;
          momentumRef?.dispose();
          momentumRef = null;
          tuiRef = null;
          resetPiTheme();
        },
        invalidate() {},
        render(_width: number): string[] { return []; },
      };
    }, { placement: "belowEditor" });
  });

  pi.on("session_info_changed", async (event, _ctx) => {
    const name = (event as any).name;
    sessionTitle = typeof name === "string" ? name : null;
    requestRender?.();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    statsTracker?.stopAll();
    // Ask for observed usage before detaching, regardless of whether the
    // producer's shutdown handler runs before or after this one.
    const ownerSessionId = ctx.sessionManager.getSessionId?.();
    if (statsTracker && ownerSessionId) pi.events?.emit?.("subagent:stats:flush", { sessionId: ownerSessionId });
    saveStats(ctx);
    statsTracker = null;
    uiPromptDepth = 0;
    setSidebarRenderCallback(null);
    momentumRef?.dispose();
    momentumRef = null;
    compositorRef?.dispose();
    compositorRef = null;
    requestRender = null;
    tuiRef = null;
    if (sessionTimerHandle) { clearInterval(sessionTimerHandle); sessionTimerHandle = null; }
    if (unsubscribeMcpStatus) { unsubscribeMcpStatus(); unsubscribeMcpStatus = null; }
    if (unsubscribeSubagentStats) { unsubscribeSubagentStats(); unsubscribeSubagentStats = null; }
    if (unsubscribeSubagentActivity) { unsubscribeSubagentActivity(); unsubscribeSubagentActivity = null; }
    stopCavemanAnim();
    stopActivityAnim();
    agentActive = false;
    cavemanLevel = null;
    activeTool = null;
    turnStartMs = null;
    resetGeneration();
    ctxSamples = [];
    sessionTitle = null;
    todos = [];
    contextTokens = null;
    contextPercent = null;
    contextWindow = null;
    currentModel = null;
    thinkingLevel = null;
    modelProvider = null;
    currentCwd = undefined;
    resetPiTheme();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    currentCwd = (ctx as any).cwd;
    if (sessionTitle === null && typeof (event as any).prompt === "string") {
      const raw = (event as any).prompt as string;
      sessionTitle = summarizePrompt(raw);
      generateTitleWithModel(raw, ctx, (title) => {
        sessionTitle = title;
        requestRender?.();
      });
    }
    updateContextUsage(ctx);
    requestRender?.();
  });

  pi.on("tool_call", async (event, ctx) => {
    currentCwd = (ctx as any).cwd;
    const toolName = (event as any).toolName ?? "";
    const input = (event as any).input;

    if (TODO_TOOL_PATTERN.test(toolName)) {
      const parsed = parseTodos(input);
      if (parsed !== null) {
        todos = parsed;
        requestRender?.();
      }
    }
  });

  pi.on("tool_result", async (event) => {
    const toolName = (event as any).toolName ?? "";

    if (WRITE_TOOLS.has(toolName.toLowerCase())) {
      invalidateWorkspaceCache();
    }

    // Todo tools (pi-todo, built-in) keep the list in the tool RESULT
    // details, not the input. The `tool_call` handler above only sees the
    // action ({ action, text, id }), so read the authoritative list here.
    if (TODO_TOOL_PATTERN.test(toolName)) {
      const parsed = parseTodos((event as any).details);
      if (parsed !== null) {
        todos = parsed;
        requestRender?.();
      }
    }

  });

  pi.on("message_start", async (event) => {
    if (event.message.role !== "assistant") return;
    resetGeneration();
    msgStartMs = performance.now();
    requestRender?.();
  });

  pi.on("message_update", async (event) => {
    const delta = event.assistantMessageEvent;
    if (event.message.role !== "assistant" || !delta) return;
    if (delta.type !== "text_delta" && delta.type !== "thinking_delta" && delta.type !== "toolcall_delta") return;
    if (!delta.delta.length) return;

    const now = performance.now();
    msgStartMs ??= now;
    firstOutputMs ??= now;
    outputChars += delta.delta.length;
    if (now === firstOutputMs) firstOutputChars = outputChars;
    const latest = tpsSamples.at(-1);
    if (latest?.t === now) latest.chars = outputChars;
    else tpsSamples.push({ t: now, chars: outputChars });
    // Keep the sample before the window so sparse streams still have a baseline.
    while (tpsSamples.length > 2 && tpsSamples[1].t <= now - TPS_WINDOW_MS) {
      tpsSamples.shift();
    }
    requestRender?.();
  });

  pi.on("message_end", async (event, ctx) => {
    currentCwd = ctx.cwd;
    if (event.message.role === "assistant") {
      const usage = event.message.usage;
      if (usage) {
        // Reported usage can still be billable on an aborted/failed response.
        statsTracker?.addUsage(usage);
        const lastOutput = tpsSamples.at(-1);
        const lastDeltaMs = lastOutput && firstOutputMs !== null ? lastOutput.t - firstOutputMs : 0;
        const streamedShare = outputChars > 0 ? (outputChars - firstOutputChars) / outputChars : 0;
        const elapsed = lastDeltaMs > 0 ? lastDeltaMs / streamedShare
          : msgStartMs === null ? 0 : performance.now() - msgStartMs;
        if (elapsed > 50 && usage.output > 0) {
          statsTracker?.setLastTps(usage.output / (elapsed / 1000));
        }
        saveStats(ctx);
      }
      resetGeneration();
    }
    requestRender?.();
  });

  pi.on("turn_start", async () => {
    turnStartMs = performance.now();
  });

  pi.on("turn_end", async (_event, ctx) => {
    currentCwd = (ctx as any).cwd;
    ctxSampleTurn++;
    updateContextUsage(ctx);
    invalidateWorkspaceCache();
    refreshCavemanLevel();
    statsTracker?.incrementTurns();
    activeTool = null;
    if (turnStartMs !== null) {
      statsTracker?.setLastTurnMs(Math.max(0, performance.now() - turnStartMs));
      turnStartMs = null;
    }
    saveStats(ctx);
    requestRender?.();
  });

  pi.on("agent_end", async (_event, ctx) => {
    statsTracker?.stopRun();
    saveStats(ctx);
    currentCwd = (ctx as any).cwd;
    updateContextUsage(ctx);
    invalidateWorkspaceCache();
    stopCavemanAnim();
    agentActive = false;
    resetGeneration();
    stopActivityAnim();
    requestRender?.();
  });

  const resetContextPace = (_event: unknown, ctx: any) => {
    ctxSamples = [];
    updateContextUsage(ctx);
    requestRender?.();
  };
  pi.on("session_compact", resetContextPace);
  pi.on("session_tree", resetContextPace);

  pi.on("model_select", async (event, ctx) => {
    const m = (event as any).model;
    if (m?.name) currentModel = m.name;
    else if (m?.id) currentModel = m.id;
    resetGeneration();
    resetContextPace(event, ctx);
  });

  pi.on("agent_start", async (_event, ctx) => {
    currentCwd = (ctx as any).cwd;
    if (uiPromptDepth === 0) statsTracker?.startRun();
    turnStartMs = null;
    resetGeneration();
    updateContextUsage(ctx);
    refreshCavemanLevel();
    startCavemanAnim();
    agentActive = true;
    startActivityAnim();
    requestRender?.();
  });

  // Waiting for a user confirmation is not active agent work. Nested prompts
  // must all close before the timer resumes, and abort/end must not restart it.
  pi.on("ui_prompt_start", async (_event, ctx) => {
    uiPromptDepth++;
    statsTracker?.stopRun();
    saveStats(ctx);
    requestRender?.();
  });

  pi.on("ui_prompt_end", async () => {
    uiPromptDepth = Math.max(0, uiPromptDepth - 1);
    if (agentActive && uiPromptDepth === 0) statsTracker?.startRun();
    requestRender?.();
  });

  pi.on("agent_settled", async (_event, ctx) => {
    // Idempotent fallback for cancellation/error paths without another run.
    statsTracker?.stopRun();
    saveStats(ctx);
    agentActive = false;
    resetGeneration();
    activeTool = null;
    stopActivityAnim();
    stopCavemanAnim();
    requestRender?.();
  });

  pi.on("tool_execution_start", async (event) => {
    const name = (event as any).toolName ?? "";
    activeTool = { name, startedAt: Date.now() };
    requestRender?.();
  });

  pi.on("tool_execution_end", async () => {
    activeTool = null;
    requestRender?.();
  });

  pi.on("thinking_level_select", async (event) => {
    thinkingLevel = (event as any).level ?? null;
    requestRender?.();
  });

  pi.registerCommand("sidebar-tui", {
    description: "Control sidebar: /sidebar-tui on | off | width <N> | todos <N> | scroll <N> | momentum <on|off> | subagents <input|sidebar|both|on|off>",
    handler: async (args, ctx) => {
      currentCwd = (ctx as any).cwd;
      const parts = (args?.trim() ?? "").split(/\s+/);
      const cmd = parts[0];

      if (cmd === "subagents") {
        const val = parts[1]?.toLowerCase();
        if (val === "input" || val === "off" || val === "1") {
          subagentsEnabled = false;
        } else if (val === "sidebar" || val === "both" || val === "on" || val === "2" || val === "3") {
          subagentsEnabled = true;
        } else {
          subagentsEnabled = !subagentsEnabled;
        }
        saveSidebarSettings({ enabled: sidebarEnabled, width: sidebarWidth, todosMax, scrollSpeed, momentum: momentumEnabled, subagents: subagentsEnabled });
        requestRender?.();
        (ctx as any).ui?.notify?.(`Sidebar subagents panel ${subagentsEnabled ? "enabled" : "disabled"}`, "info");
        return;
      }

      if (cmd === "width") {
        const n = parseInt(parts[1] ?? "", 10);
        if (isNaN(n) || n < 10 || n > 120) {
          (ctx as any).ui?.notify?.("Usage: /sidebar-tui width <10-120>", "warning");
          return;
        }
        sidebarWidth = n;
        saveSidebarSettings({ enabled: sidebarEnabled, width: sidebarWidth, todosMax, scrollSpeed, momentum: momentumEnabled, subagents: subagentsEnabled });
        if (compositorRef && tuiRef) {
          compositorRef.dispose();
          compositorRef = null;
          const comp = new SidebarCompositor(tuiRef, () => buildSidebarContext(currentCwd), sidebarWidth);
          comp.install();
          compositorRef = comp;
          requestRender?.();
        }
        (ctx as any).ui?.notify?.(`Sidebar width set to ${n}`, "info");
        return;
      }

      if (cmd === "todos") {
        const n = parseInt(parts[1] ?? "", 10);
        if (isNaN(n) || n < MIN_TODOS_MAX || n > MAX_TODOS_MAX) {
          (ctx as any).ui?.notify?.(`Usage: /sidebar-tui todos <${MIN_TODOS_MAX}-${MAX_TODOS_MAX}>`, "warning");
          return;
        }
        todosMax = n;
        saveSidebarSettings({ enabled: sidebarEnabled, width: sidebarWidth, todosMax, scrollSpeed, momentum: momentumEnabled, subagents: subagentsEnabled });
        requestRender?.();
        (ctx as any).ui?.notify?.(`Todos max set to ${n}`, "info");
        return;
      }

      if (cmd === "scroll") {
        const n = parseInt(parts[1] ?? "", 10);
        if (isNaN(n) || n < MIN_SCROLL_SPEED || n > MAX_SCROLL_SPEED) {
          (ctx as any).ui?.notify?.(`Usage: /sidebar-tui scroll <${MIN_SCROLL_SPEED}-${MAX_SCROLL_SPEED}>`, "warning");
          return;
        }
        scrollSpeed = n;
        saveSidebarSettings({ enabled: sidebarEnabled, width: sidebarWidth, todosMax, scrollSpeed, momentum: momentumEnabled, subagents: subagentsEnabled });
        applyScrollSpeed(tuiRef, scrollSpeed);
        momentumRef?.setBaseSpeed(scrollSpeed);
        (ctx as any).ui?.notify?.(`Scroll speed set to ${n} lines`, "info");
        return;
      }

      if (cmd === "momentum") {
        const val = parts[1]?.toLowerCase();
        if (val !== "on" && val !== "off") {
          (ctx as any).ui?.notify?.("Usage: /sidebar-tui momentum <on|off>", "warning");
          return;
        }
        momentumEnabled = val === "on";
        saveSidebarSettings({ enabled: sidebarEnabled, width: sidebarWidth, todosMax, scrollSpeed, momentum: momentumEnabled, subagents: subagentsEnabled });
        momentumRef?.setEnabled(momentumEnabled);
        (ctx as any).ui?.notify?.(`Scroll momentum ${momentumEnabled ? "enabled" : "disabled"}`, "info");
        return;
      }

      if (cmd !== "on" && cmd !== "off") {
        (ctx as any).ui?.notify?.("Usage: /sidebar-tui on | off | width <N> | todos <N> | scroll <N> | momentum <on|off> | subagents <on|off>", "warning");
        return;
      }

      setSidebarEnabled(cmd === "on", ctx);
    },
  });

  pi.registerShortcut("ctrl+shift+t", {
    description: "Toggle sidebar on/off",
    handler: async (ctx) => {
      currentCwd = (ctx as any).cwd;
      setSidebarEnabled(!sidebarEnabled, ctx);
    },
  });

  pi.registerCommand("session-title", {
    description: "Set session title shown in sidebar",
    handler: async (args, ctx) => {
      const title = args?.trim() ?? "";
      if (!title) {
        (ctx as any).ui?.notify?.("Usage: /session-title <text>", "warning");
        return;
      }
      sessionTitle = title;
      requestRender?.();
      (ctx as any).ui?.notify?.(`Session title set: ${title}`, "info");
    },
  });

  pi.registerCommand("sidebar-scroll", {
    description: "Scroll sidebar panel: /sidebar-scroll up | down | top | bottom | <lines>",
    handler: async (args, ctx) => {
      if (!compositorRef) {
        (ctx as any).ui?.notify?.("Sidebar is not active.", "warning");
        return;
      }
      const arg = args?.trim().toLowerCase() || "down";
      if (arg === "up") {
        compositorRef.scrollBy(-3);
      } else if (arg === "down") {
        compositorRef.scrollBy(3);
      } else if (arg === "top" || arg === "start") {
        compositorRef.scrollToTop();
      } else if (arg === "bottom" || arg === "end") {
        compositorRef.scrollToBottom();
      } else {
        const n = parseInt(arg, 10);
        if (!isNaN(n)) {
          compositorRef.scrollBy(n);
        } else {
          (ctx as any).ui?.notify?.("Usage: /sidebar-scroll up | down | top | bottom | <lines>", "warning");
          return;
        }
      }
    },
  });

  pi.registerShortcut("alt+shift+up", {
    description: "Scroll sidebar up",
    handler: async () => {
      compositorRef?.scrollBy(-3);
    },
  });

  pi.registerShortcut("alt+shift+down", {
    description: "Scroll sidebar down",
    handler: async () => {
      compositorRef?.scrollBy(3);
    },
  });

  pi.registerShortcut("ctrl+alt+up", {
    description: "Scroll sidebar up",
    handler: async () => {
      compositorRef?.scrollBy(-3);
    },
  });

  pi.registerShortcut("ctrl+alt+down", {
    description: "Scroll sidebar down",
    handler: async () => {
      compositorRef?.scrollBy(3);
    },
  });

  pi.registerShortcut("alt+pageUp", {
    description: "Scroll sidebar page up",
    handler: async () => {
      compositorRef?.scrollBy(-10);
    },
  });

  pi.registerShortcut("alt+pageDown", {
    description: "Scroll sidebar page down",
    handler: async () => {
      compositorRef?.scrollBy(10);
    },
  });
}

export * from "./panels/registry.ts";
