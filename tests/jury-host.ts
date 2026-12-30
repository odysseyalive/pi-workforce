/** An isolated host for jury tests: temporary HOME and PI_CODING_AGENT_DIR, a juror that is a
 * script which records its prompt, and a session kept in the shape and API of Pi's own. */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TYPEBOX_STUB = "export const Type = new Proxy({}, { get: () => () => ({}) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { url: "data:text/javascript," + encodeURIComponent(TYPEBOX_STUB), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

export function isolated(t: any) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(?:PI_WORKFORCE_|PWF_|OWF_|WORKFORCE_)/.test(key)) delete process.env[key];
  }
  const root = mkdtempSync(join(tmpdir(), "pwf-jury-"));
  const dir = (name: string) => { mkdirSync(join(root, name), { recursive: true }); return join(root, name); };
  const [home, agent, project, heavy, bin] = ["home", "agent", "project", "heavy", "bin"].map(dir);
  const thresholds = join(root, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({ version: 1, samples: { blind: 0, audit: 0 }, jury: { enabled: true } }));
  const starts = join(root, "starts.jsonl");
  Object.assign(process.env, {
    HOME: home, PI_CODING_AGENT_DIR: agent, WORKFORCE_SUBAGENTS_DIR: dir("subagents"),
    WORKFORCE_BG_DIR: dir("bg"), WORKFORCE_HEAVY_DIR: heavy, PI_WORKFORCE_GATE: "off",
    PI_WORKFORCE_BG: "off", PI_WORKFORCE_LOOP: "off", PI_WORKFORCE_THRESHOLDS: thresholds,
    PWF_TEST_STARTS: starts, PATH: bin + ":" + (process.env.PATH || ""),
  });
  writeFileSync(join(dir("agent/workforce/agents"), "juror.md"),
    "---\nname: juror\ndescription: test juror\ntools: [read]\nspawn: false\nreadonly: true\n---\nJudge.\n");
  writeFileSync(join(bin, "pi"), [
    "#!/usr/bin/env node",
    "const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');",
    "require('node:fs').appendFileSync(process.env.PWF_TEST_STARTS, JSON.stringify(process.argv.at(-1)) + '\\n');",
    "emit({ type: 'session', id: 'child-juror' });",
    "emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok: yes\\nreason: shown\\nnotes: none\\ncategory: other' }] } });",
    "emit({ type: 'agent_settled', aborted: false });",
  ].join("\n") + "\n", { mode: 0o755 });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, agent, project, heavy,
    prompts: (): string[] => {
      try { return readFileSync(starts, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
      catch { return []; }
    },
    busy: (session: string, active: boolean) => writeFileSync(join(heavy, "state.json"), JSON.stringify({ version: 1,
      active: active ? [{ id: "h-1", pid: process.pid, session, state: "active" }] : [], queue: [], notices: [] })) };
}

/** Entries as Pi writes them, one JSON line each when there is a file. */
export function fakeSession(session: string, file?: string, parentSession?: string) {
  const entries: any[] = [];
  let leaf: string | null = null;
  const header = { type: "session", version: 3, id: session, cwd: "/project", ...(parentSession ? { parentSession } : {}) };
  if (file) writeFileSync(file, JSON.stringify(header) + "\n");
  const add = (type: string, fields: any): string => {
    const entry = { type, id: (0xa0000000 + entries.length).toString(16), parentId: leaf,
      timestamp: "2026-01-01T00:00:00.000Z", ...fields };
    entries.push(entry);
    leaf = entry.id;
    if (file) appendFileSync(file, JSON.stringify(entry) + "\n");
    return entry.id;
  };
  const say = (message: any) => add("message", { message });
  let calls = 0;
  return {
    entries, add,
    /** What /tree does without a summary: the next entry follows this one. */
    tree: (id: string | null) => { leaf = id; },
    user: (text: string) => say({ role: "user", content: text }),
    said: (text: string) => say({ role: "assistant", content: [{ type: "text", text }] }),
    run: (command: string, output: string, isError = false) => {
      const id = `toolu_${calls += 1}`;
      return [say({ role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] }),
        say({ role: "toolResult", toolCallId: id, toolName: "bash", isError, content: [{ type: "text", text: output }] })];
    },
    manager: {
      getSessionId: () => session,
      getSessionFile: () => file,
      getLeafId: () => leaf,
      getEntries: () => entries.slice(),
      getHeader: () => header,
      getBranch: (from?: string) => {
        const path: any[] = [];
        for (let id = from ?? leaf; id;) {
          const entry = entries.find((item) => item.id === id);
          if (!entry) break;
          path.unshift(entry);
          id = entry.parentId;
        }
        return path;
      },
    } as any,
  };
}

/** `extra`: parts of Pi's own interface that a test wants to see used, such as registerTool. */
export async function createHost(project: string, kept: ReturnType<typeof fakeSession>, extra: Record<string, any> = {}) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const notes: string[] = [];
  const ctx: any = {
    cwd: project, hasUI: true, mode: "rpc", model: { provider: "stub", id: "stub" }, thinkingLevel: "off",
    sessionManager: kept.manager, abort: async () => {},
    ui: { notify: (message: string) => { notes.push(message); }, setWidget() {}, setStatus() {},
      select: async () => undefined, input: async () => undefined },
  };
  const { default: workforce } = await import("../pwf/plugin/index.ts");
  workforce({
    on: (name: string, handler: any) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool() {}, registerCommand() {}, getActiveTools: () => ["read", "bash"],
    sendUserMessage: async () => {}, sendMessage() {}, ...extra,
  } as any);
  const emit = async (name: string, event: any = {}) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
    return result;
  };
  let calls = 0;
  return {
    ctx, emit, notes,
    ask: async (text: string) => { await emit("input", { source: "interactive", text }); kept.user(text); },
    run: async (command: string, output: string) => {
      kept.run(command, output);
      await emit("tool_execution_end", { toolName: "bash", toolCallId: `c-${calls += 1}`, isError: false,
        args: { command }, result: { content: [{ type: "text", text: output }] } });
    },
    reply: async (text: string) => {
      kept.said(text);
      return emit("turn_end", { message: { role: "assistant", content: [{ type: "text", text }] }, entries: [], toolResults: [] });
    },
  };
}
