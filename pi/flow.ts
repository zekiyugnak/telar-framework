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
- Roles, default models and review rules: ${root}/skills/telar-flow/SKILL.md. Read it when you delegate work or a change is ready for review. There \${CLAUDE_PLUGIN_ROOT} means ${root}, its select and review commands need --host pi, and GPT models belong to Pi: do not start them through these scripts.
- When a change is ready, suggest /telar-review to the user: Claude Opus reviews what GPT or Gemini wrote. /telar-review-plan <file> criticizes a plan.
- If no independent review was possible, tell the user why. Your own reading does not replace it.
- Do not pick or start a model on an API key yourself; that is the user's choice.`;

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
