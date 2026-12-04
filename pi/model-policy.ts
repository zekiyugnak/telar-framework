export type ModelIdentity = { provider: string; id: string };

export function modelFamily(model?: ModelIdentity): "Codex" | "Gemini" | undefined {
  if (model?.provider === "openai-codex") return "Codex";
  if ((model?.provider === "google" || model?.provider === "google-vertex") && model.id.startsWith("gemini-")) {
    return "Gemini";
  }
}

export function modelLabel(model: ModelIdentity): string {
  return `${model.provider}/${model.id}`;
}

export function resolveRoles<M extends ModelIdentity>(active: M, available: readonly M[], overrides: unknown = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || Object.keys(overrides).some(key =>
    !['architect', 'developer', 'reviewer', 'verifier'].includes(key))) throw new Error('Invalid Pi role profile.');
  const ids = overrides as Record<string, unknown>;
  const native = available.filter(model => modelFamily(model));
  const choose = (role: string, fallback?: M): M => {
    const exact = ids[role];
    if (exact === undefined && fallback && modelFamily(fallback)) return fallback;
    const matching = native.find(model => modelLabel(model) === exact);
    if (!matching) throw new Error(`Required native model unavailable for ${role}; no fallback.`);
    return matching;
  };
  const architect = choose('architect', active);
  const developer = choose('developer', active);
  const other = native.find(model => modelFamily(model) !== modelFamily(developer));
  const reviewer = choose('reviewer', other);
  const verifier = choose('verifier', reviewer);
  if (modelFamily(reviewer) === modelFamily(developer) || modelFamily(verifier) === modelFamily(developer)) {
    throw new Error('Reviewer and verifier must use the opposite native family from the developer.');
  }
  return { architect, developer, reviewer, verifier };
}
