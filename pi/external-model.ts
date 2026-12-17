/**
 * The only way from Telar's Pi commands to a model. Pi's own models run inside Pi, and a model that may be billed
 * by use only after a yes for this one command. Claude and Gemini (agy) run through Telar's shared runner.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ExternalModel, modelFamily, modelLabel, paidRoute } from "./model-policy.ts";

const packageRequire = createRequire(import.meta.url);
const { loadModels, providerProblem } = packageRequire("../scripts/tl-telar-models.js");
const { gitRoot } = packageRequire("../scripts/tl-telar-review-package.js");
const catalog = packageRequire("../resources/models/catalog.json") as { families: Record<string, { provider: string }> };
const runner = fileURLToPath(new URL("./external-runner.js", import.meta.url));
// Longer than the runner's own limit of 540 s, so that it can end the provider and say why.
export const externalTimeout = 600_000;

export type PiModel = NonNullable<ExtensionCommandContext["model"]>;
export type AnyModel = PiModel | ExternalModel;
export type Ask = (model: AnyModel, system: string, data: string,
  options: { signal?: AbortSignal; timeout: number; maxTokens: number; effort?: string; sentFiles?: string[] }) => Promise<string>;

/** Claude is the fixed base; Gemini counts only when the owner turned it on and allowed it for this project. */
export function externalModels(cwd: string): ExternalModel[] {
  let root: string | null = null;
  try { root = gitRoot(cwd); } catch { /* outside a repository there is no project permission */ }
  const settings = loadModels(root);
  return Object.entries(catalog.families).flatMap(([family, { provider }]) =>
    provider === "claude" || (provider === "gemini" && !providerProblem(settings, "gemini", "read")) ? [new ExternalModel(provider, family)] : []);
}

/** Pi's own models that Telar can use, within the model scope of the session. */
export function piModels(ctx: ExtensionCommandContext): PiModel[] {
  const scope = new Set(ctx.scopedModels.map(entry => modelLabel(entry.model)));
  return ctx.modelRegistry.getAvailable().filter(model => modelFamily(model) && (!scope.size || scope.has(modelLabel(model))));
}

/**
 * A question where only an explicit yes counts. Enter means no: Pi's own confirm dialog starts on "Yes", and without
 * a UI there is no answer.
 */
export async function agrees(ctx: ExtensionCommandContext, question: string): Promise<boolean> {
  return await ctx.ui.select(question, ["No", "Yes"]) === "Yes";
}

/** A notice that is also seen without a UI (`pi -p`), where Pi drops notifications. */
export function tell(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error") {
  if (ctx.hasUI) ctx.ui.notify(message, level);
  else console.error(message);
}

/** Asks before models that may be billed by use. The labels the user agreed to, for this command only; undefined after a no. */
export async function approvePaid(ctx: ExtensionCommandContext, models: readonly AnyModel[]): Promise<Set<string> | undefined> {
  const paid = new Map(models.flatMap(model => {
    const reason = paidRoute(ctx.modelRegistry, model);
    return reason ? [[modelLabel(model), reason] as const] : [];
  }));
  if (paid.size && !await agrees(ctx, `Use a model that may be billed by use?\n${[...paid.values()].join("\n")}\nContinue with it for this command?`)) return;
  return new Set(paid.keys());
}

export function createAsk(pi: ExtensionAPI, ctx: ExtensionCommandContext, root: string, approved: ReadonlySet<string>): Ask {
  const shown = new Set<string>();
  return async (model, system, data, { signal, timeout, maxTokens, effort, sentFiles = [] }) => {
    if (model instanceof ExternalModel) {
      const { answer, warnings } = await askExternal(pi, model, { root, system, data, signal, sentFiles });
      for (const warning of warnings.filter(text => !shown.has(text))) {
        shown.add(warning);
        ctx.ui.notify(`${modelLabel(model)}: ${warning}`, "warning");
      }
      return answer;
    }
    if (!modelFamily(model)) throw new Error("Unsupported model; no fallback.");
    const paid = paidRoute(ctx.modelRegistry, model); // again here: the sign-in can change while a command runs
    if (paid && !approved.has(modelLabel(model))) throw new Error(`${paid} No request was made.`);
    const deadline = AbortSignal.timeout(timeout);
    const result = await ctx.modelRegistry.complete(model, { systemPrompt: system, messages: [{ role: "user", content: data, timestamp: Date.now() }] },
      { maxTokens, ...(effort && { reasoningEffort: effort }), signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    if (result.stopReason !== "stop") throw new Error(`Native model ${modelLabel(model)} did not complete (${result.stopReason}).`);
    return result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
  };
}

async function askExternal(pi: ExtensionAPI, model: ExternalModel,
  { root, system, data, signal, sentFiles }: { root: string; system: string; data: string; signal?: AbortSignal; sentFiles: string[] }): Promise<{ answer: string; warnings: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "telar-ask-"));
  try {
    const file = join(dir, "question.json");
    const prompt = `${system}\n\nEverything you may use is in this message. Use no tools.\n\n## Input (JSON)\n\n${data}`;
    await writeFile(file, JSON.stringify({ family: model.id, prompt, sentFiles }), { mode: 0o600 });
    const result = await runScript(pi, [runner, file], { cwd: root, signal });
    if (result.status !== "ok") throw new Error(`${modelLabel(model)} did not answer (${result.errorClass}): ${result.error}`);
    return { answer: JSON.stringify(result.answer), warnings: result.warnings ?? [] };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs a Telar script that prints one JSON object, also when it fails. */
export async function runScript(pi: ExtensionAPI, argv: string[], { cwd, signal }: { cwd: string; signal?: AbortSignal }) {
  const { stdout, stderr, killed } = await pi.exec("node", argv, { cwd, signal, timeout: externalTimeout, maxBuffer: 8 * 1024 * 1024 });
  try { return JSON.parse(stdout); } catch {
    throw new Error(killed ? "The external model was stopped before it answered." : `The external model could not be started: ${stderr.trim().split("\n")[0] || "no output"}`);
  }
}
