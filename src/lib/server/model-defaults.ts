import { LOCAL_MODEL, type ModelTarget } from "../shared/types";

export function defaultModelTarget(): ModelTarget {
  if (process.env.OPENCREWBOT_CLOUD_MODE === "1") {
    const model = process.env.OPENCREWBOT_DEFAULT_MODEL?.trim();

    if (!model) {
      throw new Error("Cloud default model is not configured.");
    }

    return {
      provider: "compatible",
      model,
    };
  }

  return {
    provider: "ollama",
    model: LOCAL_MODEL,
  };
}