export type ModelIdentity = { provider: string; id: string };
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
  getProviderAuthStatus(provider: string): { source?: string; label?: string };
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

export const codeReviewer = "claude/opus";
export const reviewerAdvice = `By default, code by GPT or Gemini is reviewed by Opus: set "reviewer" to "${codeReviewer}" in .tl-telar/pi-roles.json, or remove it.`;

/**
 * `available` holds Pi's models and the external ones. Only the active model and the models that the profile names
 * get a role; nothing else is picked. Opus reviews the code, because GPT or Gemini wrote it. The profile can name
 * another reviewer, but never one of the family that writes; the caller has to ask the user before it uses that one.
 */
export function resolveRoles<M extends ModelIdentity>(active: M, available: readonly M[], overrides: unknown = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || Object.keys(overrides).some(key =>
    !['architect', 'developer', 'reviewer', 'verifier'].includes(key))) throw new Error('Invalid Pi role profile.');
  const ids = overrides as Record<string, unknown>;
  const choose = (role: string, fallback: M): M => {
    if (ids[role] === undefined) return fallback;
    const matching = available.find(model => modelFamily(model) && modelLabel(model) === ids[role]);
    if (!matching) throw new Error(`The model for ${role}, ${JSON.stringify(ids[role])}, is not available; no fallback.`);
    return matching;
  };
  const opus = available.find(model => model instanceof ExternalModel && modelLabel(model) === codeReviewer);
  if (!opus && ids.reviewer === undefined) throw new Error(`${codeReviewer} is not available, so no independent review is possible.`);
  const reviewer = choose('reviewer', opus!);
  const architect = choose('architect', active);
  const developer = choose('developer', active);
  const verifier = choose('verifier', reviewer);
  if (developer instanceof ExternalModel) throw new Error('The developer must be a model of Pi itself.');
  if (modelFamily(reviewer) === modelFamily(developer)) {
    throw new Error(`The reviewer ${modelLabel(reviewer)} is of the same family as the developer, so its review would not be independent. ${reviewerAdvice}`);
  }
  if (modelFamily(verifier) === modelFamily(developer)) throw new Error('The verifier must be of another family than the developer.');
  return { architect, developer, reviewer, verifier };
}
