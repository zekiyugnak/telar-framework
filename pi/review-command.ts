import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { createAsk, externalModels, piModels, requirePiRoutes, tell, type AnyModel } from "./external-model.ts";
import { codeReviewer, modelFamily, modelLabel } from "./model-policy.ts";
import { runPlanReview } from "./plan-review.ts";

const usage = `Usage: /telar-review-plan [--iteration 1|2|3] [--reviewer <provider/model>] <project-relative Markdown path>
Without --reviewer the second family is ${codeReviewer}, through Claude Code on a claude.ai subscription.`;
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
  let running: AbortController | undefined;
  pi.on("session_shutdown", () => { running?.abort(); });
  pi.registerCommand("telar-review-plan", {
    description: "Review a plan with three independent reviewers of two model families (default: your Pi model and Claude Opus)",
    handler: async (args, ctx) => {
      if (!ctx.hasUI || running || !ctx.isIdle()) {
        tell(ctx, "Plan review needs an idle interactive or RPC session.", "warning");
        return;
      }
      const match = /^(?:--iteration\s+([123])\s+)?(?:--reviewer\s+(\S+)\s+)?((?!--).+)$/s.exec(args.trim());
      if (!match) {
        ctx.ui.notify(usage, "error");
        return;
      }
      const iteration = Number(match[1] ?? 1);
      const reviewer = match[2] ?? codeReviewer;
      const primary = ctx.model;
      const family = modelFamily(primary);
      if (!primary || !family) {
        ctx.ui.notify("Plan review requires a Codex or Gemini model of Pi. Select one with /model.", "error");
        return;
      }

      const controller = new AbortController();
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
      running = controller;
      try {
        const plan = await loadPlan(ctx.cwd, match[3].trim());
        const counterpart = [...externalModels(ctx.cwd), ...piModels(ctx)].find((model: AnyModel) => modelLabel(model) === reviewer);
        if (!counterpart || modelFamily(counterpart) === family) {
          ctx.ui.notify(`${reviewer} is not available as a reviewer of another family than ${family}. Plan review blocked; no fallback.`, "error");
          return;
        }
        requirePiRoutes(ctx, [primary, counterpart]);
        const brief = await ctx.ui.input(`Original request (sent with ${plan.planPath} to ${modelLabel(primary)} and ${modelLabel(counterpart)})`);
        const userRequest = brief?.trim();
        if (!userRequest) {
          ctx.ui.notify("Plan review cancelled: the original request is required.", "info");
          return;
        }
        if (Buffer.byteLength(userRequest) > 16 * 1024) throw new Error("The original request exceeds 16 KiB.");

        const ask = createAsk(pi, ctx, ctx.cwd);
        const unavailable = new Set<string>(); // the verdict itself only says that a reviewer did not complete
        const result = await runPlanReview({ ...plan, userRequest, iteration }, { primary, counterpart }, async (model, prompt) => {
          try {
            signal.throwIfAborted();
            return await ask(model, prompt.system, prompt.data, { signal, timeout: 90_000, maxTokens: 8192, sentFiles: [plan.planPath] });
          } catch (error) {
            unavailable.add(error instanceof Error ? error.message : "unknown error");
            throw error;
          }
        });
        const findings = [...result.all_blockers, ...result.all_advisories].map(finding =>
          `${finding.rule}: ${finding.summary}${finding.explanation ? ` ${finding.explanation}` : ""}`
          + finding.evidence.map(cite => `\n  ${cite.file}:${cite.line} — ${cite.snippet}`).join(""));
        ctx.ui.notify([
          `Telar plan review — ${result.overall_verdict} (iteration ${iteration} of 3)`,
          ...result.reviewers.map(r => `${r.role}: ${r.verdict} · ${r.model}`),
          ...findings,
          ...[...unavailable].map(reason => `No review: ${reason}`),
          "Plan text and original request only; repository contents were not verified.",
          ...(result.overall_verdict === "FAIL" ? [result.max_iterations_reached
            ? "Escalate to the plan owner; no automatic override or retry."
            : "Address the blockers before running the next iteration."] : []),
        ].join("\n"), result.overall_verdict === "PASS" ? "info" : "error");
      } catch (error) {
        ctx.ui.notify(`Plan review blocked: ${error instanceof Error ? error.message : "unexpected error"}`, "error");
      } finally {
        running = undefined;
      }
    },
  });
}
