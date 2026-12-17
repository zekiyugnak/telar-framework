import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerChangeReview } from "./change-review.ts";
import { createAsk, externalModels, tell } from "./external-model.ts";
import { registerFlow } from "./flow.ts";
import { piRouteProblem } from "./model-policy.ts";
import { registerPlanReview } from "./review-command.ts";
import { registerOrchestration } from "./orchestrate-command.ts";
import { loadCheckpoint } from "./project-state.ts";

const primer = fileURLToPath(new URL("../scripts/tl-telar-prime.sh", import.meta.url));
const okfSkill = fileURLToPath(new URL("../skills/okf-knowledge-authoring.md", import.meta.url));

export default function telarPi(pi: ExtensionAPI) {
  registerFlow(pi);
  registerChangeReview(pi);
  registerPlanReview(pi);
  registerOrchestration(pi);
  pi.registerCommand("telar-status", {
    description: "Show the Telar Pi model policy and local project state",
    handler: async (_args, ctx) => {
      const blocked = ctx.model && piRouteProblem(ctx.modelRegistry, ctx.model);
      const state = join(ctx.cwd, ".tl-telar");
      let progress = "Pi run: none";
      try {
        const checkpoint = await loadCheckpoint(ctx.cwd);
        if (checkpoint) {
          const { phase, completed, plan, current } = checkpoint.run;
          progress = `Pi run: ${phase.toUpperCase()} · ${completed.length}/${plan.units.length} complete${current ? ` · ${current}` : ""}`;
        }
      } catch {
        progress = "Pi run: checkpoint unreadable";
      }
      const gemini = externalModels(ctx.cwd).some(model => model.provider === "gemini");
      ctx.ui.notify([
        `Telar host: Pi · model: ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none"}`,
        blocked || !ctx.model ? `Telar model unavailable: ${blocked ?? 'select native Codex with ChatGPT OAuth in /model.'}` : 'Telar model: Pi-native Codex with ChatGPT OAuth.',
        `Reviewer: no Claude on Pi. Gemini through agy: ${gemini ? "allowed here; account route must still be verified" : "off"}.`,
        "No API key fallback for Telar commands.",
        "GPT models: neither Pi nor Telar checks the ChatGPT plan type here, so a free plan or one that is billed by use is not noticed.",
        `Knowledge base: ${existsSync(join(state, "knowledge")) ? "present" : "not found"}`,
        `Active plan file: ${existsSync(join(state, "plans", "active-plan.md")) ? "present" : "not found"}`,
        progress,
      ].join("\n"), blocked ? "warning" : "info");
    },
  });

  pi.registerCommand("telar-prime", {
    description: "Read the local Telar knowledge base without starting a model turn",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("Usage: /telar-prime", "warning");
        return;
      }
      if (!existsSync(join(ctx.cwd, ".tl-telar", "knowledge"))) {
        ctx.ui.notify("No .tl-telar/knowledge directory at the current working directory.", "info");
        return;
      }
      const result = await pi.exec("bash", [primer], { cwd: ctx.cwd, timeout: 10_000, maxBuffer: 64 * 1024 });
      if (result.killed || result.truncated) {
        ctx.ui.notify("Telar prime exceeded its time or output limit.", "error");
      } else if (result.code !== 0) {
        ctx.ui.notify(result.stderr.trim() || `Telar prime failed (exit ${result.code}).`, "error");
      } else {
        ctx.ui.notify(result.stdout.trim() || "No facts returned.", "info");
      }
    },
  });

  pi.registerCommand("telar-okf", {
    description: "Draft OKF guidance with native Codex on ChatGPT OAuth (no automatic writes)",
    handler: async (args, ctx) => {
      if (!args.trim()) {
        tell(ctx, "Usage: /telar-okf <knowledge task>", "warning");
        return;
      }
      if (!ctx.isIdle()) {
        tell(ctx, "Wait for the current Pi turn to finish before running /telar-okf.", "warning");
        return;
      }
      const selected = ctx.model;
      const problem = selected ? piRouteProblem(ctx.modelRegistry, selected) : "Select a native Codex model with /model.";
      if (!selected || problem) {
        tell(ctx, `Nothing was sent. ${problem}`, "error");
        return;
      }
      try {
        // Pin the checked model for the completion. A queued user turn could use a different active model.
        const guidance = readFileSync(okfSkill, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
        const content = await createAsk(pi, ctx, ctx.cwd)(selected,
          `Draft OKF material from the supplied request using the following guidance. No tools or repository access are available; never claim the draft was applied or reviewed.\n\n${guidance}`,
          args.trim(), { signal: ctx.signal, timeout: 120_000, maxTokens: 8192 });
        pi.sendMessage({ customType: 'telar-okf', display: true, content: `OKF draft — not applied or independently reviewed\n\n${content}` });
      } catch (error) {
        tell(ctx, `OKF draft unavailable: ${error instanceof Error ? error.message : 'unexpected error'}`, "error");
      }
    },
  });
}
