import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { modelFamily, modelLabel } from "./model-policy.ts";
import { runPlanReview } from "./plan-review.ts";

const usage = "Usage: /telar-review-plan [--iteration 1|2|3] <project-relative Markdown path>";
const planLimit = 64 * 1024;

async function loadPlan(cwd: string, path: string) {
  const root = await realpath(cwd);
  let file: string;
  try { file = await realpath(resolve(root, path)); } catch { throw new Error("Plan file not found or unreadable."); }
  const planPath = relative(root, file);
  if (isAbsolute(path) || !planPath || planPath === ".." || planPath.startsWith(`..${sep}`) || isAbsolute(planPath)
    || extname(planPath).toLowerCase() !== ".md") throw new Error("The plan must be a Markdown file inside the project.");

  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > planLimit) throw new Error("The plan must be a regular file of at most 64 KiB.");
    const bytes = Buffer.alloc(planLimit + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > planLimit) throw new Error("The plan exceeds 64 KiB.");
    const planText = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    if (planText.replace(/\s/g, "").length < 50 || planText.includes("\0")) throw new Error("The plan is empty, a stub, or not text.");
    return { planPath: planPath.split(sep).join("/"), planText };
  } finally {
    await handle.close();
  }
}

export function registerPlanReview(pi: ExtensionAPI) {
  let running = false;
  pi.registerCommand("telar-review-plan", {
    description: "Review a plan with three independent Pi-native Codex/Gemini reviewers",
    handler: async (args, ctx) => {
      if (!ctx.hasUI || running || !ctx.isIdle()) {
        ctx.ui.notify("Plan review needs an idle interactive or RPC session.", "warning");
        return;
      }
      const raw = args.trim();
      const match = /^--iteration\s+([123])\s+(.+)$/s.exec(raw);
      if (!raw || (raw.startsWith("--") && !match)) {
        ctx.ui.notify(usage, "error");
        return;
      }
      const iteration = match ? Number(match[1]) : 1;
      const primary = ctx.model;
      const family = modelFamily(primary);
      if (!primary || !family) {
        ctx.ui.notify("Plan review requires a native Codex or Gemini model. Select one with /model.", "error");
        return;
      }

      running = true;
      try {
        const plan = await loadPlan(ctx.cwd, (match ? match[2] : raw).trim());
        const available = ctx.modelRegistry.getAvailable();
        const scope = new Set(ctx.scopedModels.map(entry => modelLabel(entry.model)));
        const otherFamily = family === "Codex" ? "Gemini" : "Codex";
        const other = new Map(available.filter(model => modelFamily(model) === otherFamily && (!scope.size || scope.has(modelLabel(model))))
          .map(model => [modelLabel(model), model] as const));
        if (!other.size) {
          ctx.ui.notify(`No available native ${otherFamily} reviewer within this Pi session's model scope. Plan review blocked; no fallback.`, "error");
          return;
        }
        const selected = other.size === 1 ? other.keys().next().value : await ctx.ui.select(`Select a native ${otherFamily} reviewer`, [...other.keys()]);
        const counterpart = selected ? other.get(selected) : undefined;
        if (!counterpart) {
          ctx.ui.notify("Plan review cancelled.", "info");
          return;
        }
        const brief = await ctx.ui.input(`Original request (sent with ${plan.planPath} to ${modelLabel(primary)} and ${modelLabel(counterpart)})`);
        const userRequest = brief?.trim();
        if (!userRequest) {
          ctx.ui.notify("Plan review cancelled: the original request is required.", "info");
          return;
        }
        if (Buffer.byteLength(userRequest) > 16 * 1024) throw new Error("The original request exceeds 16 KiB.");

        const result = await runPlanReview({ ...plan, userRequest, iteration }, { primary, counterpart }, async (model, prompt) => {
          const deadline = AbortSignal.timeout(90_000);
          const response = await ctx.modelRegistry.complete(model, {
            systemPrompt: prompt.system,
            messages: [{ role: "user", content: prompt.data, timestamp: Date.now() }],
          }, { maxTokens: 8192, signal: ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline });
          if (response.stopReason !== "stop") throw new Error("Incomplete reviewer response.");
          return response.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
        });
        const findings = [...result.all_blockers, ...result.all_advisories].map(finding =>
          `${finding.rule}: ${finding.summary}${finding.explanation ? ` ${finding.explanation}` : ""}`
          + finding.evidence.map(cite => `\n  ${cite.file}:${cite.line} — ${cite.snippet}`).join(""));
        ctx.ui.notify([
          `Telar plan review — ${result.overall_verdict} (iteration ${iteration} of 3)`,
          ...result.reviewers.map(r => `${r.role}: ${r.verdict} · ${r.model}`),
          ...findings,
          "Plan text and original request only; repository contents were not verified.",
          ...(result.overall_verdict === "FAIL" ? [result.max_iterations_reached
            ? "Escalate to the plan owner; no automatic override or retry."
            : "Address the blockers before running the next iteration."] : []),
        ].join("\n"), result.overall_verdict === "PASS" ? "info" : "error");
      } catch (error) {
        ctx.ui.notify(`Plan review blocked: ${error instanceof Error ? error.message : "unexpected error"}`, "error");
      } finally {
        running = false;
      }
    },
  });
}
