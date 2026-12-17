/**
 * The light flow in Pi: the same reminder that Claude Code gets at the start of a session, and a warning when the
 * chosen model may be billed by use. Both only in projects with a .tl-telar directory.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { modelLabel, paidRoute } from "./model-policy.ts";

const { reminder } = createRequire(import.meta.url)("../scripts/tl-telar-flow-reminder.js");
const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");

const piNote = `In Pi:
- The active Pi model supervises. Use a task recipe from ${root}/resources/workflow-recipes.json to choose steps; in Light these guide the plan, not a scheduler.
- For a change suggest /telar-review; for a plan suggest /telar-review-plan <file>. A native GPT review requires ChatGPT OAuth. Authorized agy can review only if its subscription route is verified. No Claude or key-based fallback.
- When no independent review is possible, report that result; your own reading does not replace it.`;

export function registerFlow(pi: ExtensionAPI) {
  let text: string | undefined;
  let warned: string | undefined;
  const warnAbout = (ctx: ExtensionContext, model: ExtensionContext["model"]) => {
    const paid = model && existsSync(join(ctx.cwd, ".tl-telar")) ? paidRoute(ctx.modelRegistry, model) : undefined;
    const label = paid && modelLabel(model!);
    if (label && label !== warned) ctx.ui.notify(`Telar: ${paid} Telar starts no such model by itself. If you did not intend this, choose another one with /model.`, "warning");
    warned = label;
  };
  pi.on("session_start", (_event, ctx) => {
    const flow = reminder({ cwd: ctx.cwd }); // null without .tl-telar, or when the project turned the reminder off
    text = flow ? `${flow}\n\n${piNote}` : undefined;
    warnAbout(ctx, ctx.model);
  });
  pi.on("model_select", (event, ctx) => warnAbout(ctx, event.model));
  // A section of the system prompt is sent once and stays; a message would be stored again with every prompt.
  pi.on("before_agent_start", event => {
    if (text) event.systemPromptOptions.sections["telar-flow"] = text;
  });
}
