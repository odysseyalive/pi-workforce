/** Optional short bash description parameter on a built-in bash override. */
import { Type } from "typebox";

export const BASH_DESCRIPTION_GUIDANCE =
  "Optional description for any bash command that may run in the background or wait for the heavy queue: " +
  "three to six plain words starting with a verb that say what the script does, not that it starts in the background, " +
  "with no codes, ids, hashes, paths or flags, such as \"Run the parser tests\".";

export type CreateBashTool = (cwd: string) => any;

const registeredHosts = new WeakSet<object>();

/** Build the bash override from createBashTool, adding the optional description parameter. */
export function buildBashTool(createBashTool: CreateBashTool, cwd: string): any {
  const base = createBashTool(cwd) ?? {};
  const { renderCall: _renderCall, renderResult: _renderResult, ...inherited } = base;
  const schema = Type.Object({
    command: Type.String({ description: "Shell command to execute" }),
    timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
    description: Type.Optional(Type.String({ description: BASH_DESCRIPTION_GUIDANCE })),
  });
  const existing = Array.isArray(base?.promptGuidelines) ? base.promptGuidelines : [];
  const promptGuidelines = existing.includes(BASH_DESCRIPTION_GUIDANCE)
    ? existing
    : [...existing, BASH_DESCRIPTION_GUIDANCE];
  return {
    ...inherited,
    name: "bash",
    label: base?.label ?? "bash",
    description: base?.description ??
      "Execute a bash command in the current working directory. Returns stdout and stderr. " +
      "Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file. " +
      "Optionally provide a timeout in seconds.",
    parameters: schema,
    promptSnippet: base?.promptSnippet ?? "Execute bash commands (ls, grep, find, etc.)",
    promptGuidelines,
    async execute(id: string, params: any, signal: any, onUpdate: any, ctx: any) {
      const { description: _description, ...execParams } = params ?? {};
      const tool = createBashTool(ctx?.cwd || cwd);
      return tool.execute(id, execParams, signal, onUpdate);
    },
  };
}

/** Lazily import Pi's bash tool factory and register the override; keep built-in bash on failure. */
export async function registerBashToolOverride(pi: any, cwd: string): Promise<boolean> {
  if (registeredHosts.has(pi)) return true;
  try {
    const module = await import("@earendil-works/pi-coding-agent");
    const createBashTool = (module as any)?.createBashTool;
    if (typeof createBashTool !== "function") return false;
    pi.registerTool(buildBashTool((dir: string) => createBashTool(dir), cwd));
    registeredHosts.add(pi);
    return true;
  } catch {
    return false;
  }
}
