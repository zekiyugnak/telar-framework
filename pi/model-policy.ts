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
