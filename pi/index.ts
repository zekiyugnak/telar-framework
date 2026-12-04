import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { modelFamily } from "./model-policy.ts";
import { registerPlanReview } from "./review-command.ts";
import { registerOrchestration } from "./orchestrate-command.ts";
import { loadCheckpoint } from "./project-state.ts";

const primer = fileURLToPath(new URL("../scripts/tl-telar-prime.sh", import.meta.url));
const okfSkill = fileURLToPath(new URL("../skills/okf-knowledge-authoring.md", import.meta.url));

export default function telarPi(pi: ExtensionAPI) {
  registerPlanReview(pi);
  registerOrchestration(pi);
  pi.registerCommand("telar-status", {
    description: "Show the Telar Pi model policy and local project state",
    handler: async (_args, ctx) => {
      const family = modelFamily(ctx.model);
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
      ctx.ui.notify([
        `Telar host: Pi · model: ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none"}`,
        family ? `Telar model: Pi-native ${family}` : "Telar model unavailable: select native Codex or Gemini with /model.",
        "External CLI adapters: disabled. Plan review and native orchestration: available.",
        `Knowledge base: ${existsSync(join(state, "knowledge")) ? "present" : "not found"}`,
        `Active plan file: ${existsSync(join(state, "plans", "active-plan.md")) ? "present" : "not found"}`,
        progress,
      ].join("\n"), "info");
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
    description: "Use Telar's OKF authoring guidance with native Codex or Gemini",
    handler: async (args, ctx) => {
      if (!args.trim()) {
        ctx.ui.notify("Usage: /telar-okf <knowledge task>", "warning");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("Wait for the current Pi turn to finish before running /telar-okf.", "warning");
        return;
      }
      if (!modelFamily(ctx.model)) {
        ctx.ui.notify("Telar Pi requires native Codex or Gemini. Select one with /model; no fallback will run.", "error");
        return;
      }
      // Keep the canonical skill out of ambient discovery: only this guarded command loads it.
      const guidance = readFileSync(okfSkill, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
      pi.sendUserMessage([
        "Use the Telar OKF guidance below. Stay in the current Pi model; do not delegate or launch external model CLIs.",
        "If an adversarial review of the knowledge change is required, report it as pending, not passed: Telar Pi only supports standalone plan review.",
        guidance,
        `User request: ${args.trim()}`,
      ].join("\n\n"));
    },
  });
}
