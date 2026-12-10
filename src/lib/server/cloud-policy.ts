import type { Bot } from "../shared/types";
import { defaultModelTarget } from "./model-defaults";

export function isCloudMode(): boolean {
  return process.env.OPENCREWBOT_CLOUD_MODE === "1";
}

export function applyCloudPolicy(bot: Bot): Bot {
  if (!isCloudMode()) return bot;

  return {
    ...bot,
    ...defaultModelTarget(),
    taskModels: {},
    fallbackModels: [],
    connections: [],
    approval: "readonly",
    tools: {
      webSearch: false,
      memory: bot.tools.memory,
      codeMode: false,
      browser: false,
      askUser: bot.tools.askUser,
    },
  };
}