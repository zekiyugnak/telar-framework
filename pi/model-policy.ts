import { createRequire } from 'node:module';

export type ModelIdentity = { provider: string; id: string };
const { families } = createRequire(import.meta.url)('../resources/models/catalog.json') as { families: Record<string, { provider: string; pattern: string }> };
const effortsAllowed = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type RoleEffort = typeof effortsAllowed[number];
const roleNames = ['architect', 'developer', 'reviewer', 'verifier', 'researcher', 'planCritic'] as const;
type RoleName = typeof roleNames[number];
export type Family = "Codex" | "Gemini" | "Claude";

/**
 * A model that Pi does not run: Telar's shared runner starts its own CLI for it (see external-model.ts).
 * Recognized by its class, never by its name, because a Pi provider can have any name.
 */
export class ExternalModel {
  readonly provider: "claude" | "gemini";
  readonly id: string;
  constructor(provider: "claude" | "gemini", id: string) {
    this.provider = provider;
    this.id = id;
  }
}

/** The family that Telar counts a model to, or undefined when Telar's commands do not use it. */
export function modelFamily(model?: ModelIdentity & { api?: string }): Family | undefined {
  if (!model) return;
  if (model instanceof ExternalModel) return model.provider === "claude" ? "Claude" : "Gemini";
  if (model.api === "pi-virtual") return; // a virtual model may pass each request on to any provider, also a paid one
  if (model.provider === "openai-codex") return "Codex";
  if ((model.provider === "google" || model.provider === "google-vertex") && model.id.startsWith("gemini-")) return "Gemini";
}

export function modelLabel(model: ModelIdentity): string {
  return `${model.provider}/${model.id}`;
}

// The part of Pi's ModelRegistry that tells how a provider signs in.
export type AuthRegistry = {
  isUsingOAuth(model: never): boolean;
  getProviderAuthStatus(provider: string): { configured?: boolean; source?: string; label?: string };
};

/** Why Pi's requests to this model may be billed by use, or undefined when they run on a sign-in. Never contains a key. */
export function paidRoute(registry: AuthRegistry, model: ModelIdentity): string | undefined {
  if (model instanceof ExternalModel) return; // the runner checks the subscription itself before it sends anything
  if (registry.isUsingOAuth(model as never)) {
    // Pi's own words: it "draws from extra usage and is billed per token, not your Claude plan limits".
    return model.provider === "anthropic" ? `${modelLabel(model)} runs on an Anthropic sign-in. Pi reports this use as extra usage that is billed per token, not as part of the Claude plan.` : undefined;
  }
  const { source, label } = registry.getProviderAuthStatus(model.provider);
  const where = source === "environment" && label && /^[A-Z0-9_, ]+$/.test(label) ? ` (${label})` : "";
  return `${modelLabel(model)} has no subscription sign-in in Pi. It runs on an API key or cloud credentials${where}, which may be billed by use.`;
}

/** Pi command eligibility, not a billing guarantee. External agy must still prove its route at dispatch. */
export function piRouteProblem(registry: AuthRegistry, model: ModelIdentity & { api?: string; baseUrl?: string }): string | undefined {
  if (model instanceof ExternalModel) return model.provider === 'gemini' ? undefined : 'Claude is not used by Telar on Pi.';
  if (model.provider !== 'openai-codex' || model.api !== 'openai-codex-responses' || model.baseUrl?.replace(/\/$/, '') !== 'https://chatgpt.com/backend-api') {
    return 'Telar on Pi requires the native ChatGPT Codex endpoint, or authorized external agy.';
  }
  const auth = registry.getProviderAuthStatus(model.provider);
  if (!registry.isUsingOAuth(model as never) || auth.source !== 'stored' || auth.configured !== true) {
    return `${paidRoute(registry, model) ?? 'The effective credential is not a configured, stored ChatGPT sign-in.'} Telar requires ChatGPT OAuth and does not use an API key.`;
  }
}

export const codeReviewer = "gemini/carbon";
export const reviewerAdvice = `Authorize an independent agy model and select it as "reviewer" in .tl-telar/pi-roles.json (default: ${codeReviewer}).`;

/**
 * `available` holds Pi's models and the external ones. Only the active model and the models that the profile names
 * get a role, except the default independent agy reviewer. A reviewer or verifier cannot belong to the writer's family.
 */
export function resolveRoles<M extends ModelIdentity>(active: M, available: readonly M[], overrides: unknown = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || Object.keys(overrides).some(key =>
    !(roleNames as readonly string[]).includes(key))) throw new Error('Invalid Pi role profile.');
  const ids = overrides as Partial<Record<RoleName, unknown>>;
  const efforts: Partial<Record<RoleName, RoleEffort>> = {};
  const choose = (role: RoleName, fallback: M | undefined, accept = (_: M) => true): M => {
    if (ids[role] === undefined) {
      if (fallback && accept(fallback)) return fallback;
      throw new Error(`${role === 'reviewer' ? codeReviewer : role} is not available, so no independent review is possible.`);
    }
    const asked = Array.isArray(ids[role]) ? ids[role] as unknown[] : [ids[role]];
    if (!asked.length || asked.length > 8) throw new Error(`Invalid Pi role profile for ${role}.`);
    const choices = asked.map(choice => {
      if (typeof choice === 'string' && /^[-\w.]+\/[-\w.]+$/.test(choice)) return { label: choice };
      if (!choice || typeof choice !== 'object' || Array.isArray(choice)) throw new Error(`Invalid Pi role profile for ${role}.`);
      const { family, effort, ...rest } = choice as Record<string, unknown>;
      if (Object.keys(rest).length || typeof family !== 'string' || !Object.hasOwn(families, family)
        || (effort !== undefined && !effortsAllowed.includes(effort as RoleEffort))) throw new Error(`Invalid Pi role family or effort for ${role}.`);
      return { family, effort: effort as RoleEffort | undefined };
    });
    let same = false;
    for (const choice of choices) {
      const matching = available.filter(model => {
        if (!modelFamily(model)) return false;
        if ('label' in choice) return modelLabel(model) === choice.label;
        if (model instanceof ExternalModel) return model.id === choice.family && families[choice.family!].provider === model.provider;
        return families[choice.family!].provider === 'codex' && model.provider === 'openai-codex' && new RegExp(families[choice.family!].pattern).test(model.id);
      }).sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }));
      const selected = matching.find(accept);
      if (selected) {
        if (choice.effort) efforts[role] = choice.effort;
        return selected;
      }
      if (matching.length) same = true;
    }
    if (same && (role === 'reviewer' || role === 'verifier')) throw new Error(`The ${role} is of the same family as the developer, so the review would not be independent. ${reviewerAdvice}`);
    throw new Error(`The model for ${role}, ${JSON.stringify(ids[role])}, is not available; no fallback.`);
  };
  const defaultReviewer = available.find(model => model instanceof ExternalModel && modelLabel(model) === codeReviewer);
  const architect = choose('architect', active);
  const developer = choose('developer', active, model => !(model instanceof ExternalModel));
  const independent = (model: M) => modelFamily(model) !== modelFamily(developer);
  const reviewer = choose('reviewer', defaultReviewer, independent);
  const verifier = choose('verifier', reviewer, independent);
  const researcher = ids.researcher !== undefined ? choose('researcher', active) : undefined;
  const planCritic = ids.planCritic !== undefined ? choose('planCritic', reviewer, independent) : undefined;
  return { architect, developer, reviewer, verifier, ...(researcher && { researcher }), ...(planCritic && { planCritic }),
    ...(Object.keys(efforts).length ? { efforts } : {}) };
}
