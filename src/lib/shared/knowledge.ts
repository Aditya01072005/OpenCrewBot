export const memoryKinds = ["preference", "project", "decision", "task-summary"] as const;
export type MemoryKind = (typeof memoryKinds)[number];

export interface MemoryScope {
  scope: "agent" | "room";
  ownerId: string;
}

export interface MemoryEntry extends MemoryScope {
  id: string;
  kind: MemoryKind;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export const skillTools = ["webSearch", "memory", "codeMode", "browser", "askUser", "connections"] as const;
export type SkillTool = (typeof skillTools)[number];

export interface Skill {
  id: string;
  name: string;
  instructions: string;
  capabilities: string[];
  tools: SkillTool[];
  updatedAt: string;
}

export type SkillInput = Omit<Skill, "id" | "updatedAt">;
