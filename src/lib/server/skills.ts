import { randomUUID } from "node:crypto";
import { z } from "zod";
import { skillTools, type Skill, type SkillTool } from "../shared/knowledge";
import { db, getBot } from "./db";
import { InputError } from "./errors";
import { toolFeature } from "./tool-permissions";

const schema = z.object({
  name: z.string().trim().min(1).max(60),
  instructions: z.string().trim().min(1).max(1200),
  capabilities: z.array(z.string().trim().min(1).max(80)).max(6),
  tools: z.array(z.enum(skillTools)).max(skillTools.length),
}).strict();

export async function listSkills() {
  const client = await db();
  const [skills, links] = await client.batch([
    "SELECT data FROM skills ORDER BY name_key",
    "SELECT bot_id, skill_id FROM agent_skills JOIN skills ON skills.id = skill_id JOIN bots ON bots.id = bot_id ORDER BY bot_id, skill_id",
  ], "read");
  return {
    skills: skills.rows.map((row) => JSON.parse(String(row.data)) as Skill),
    assignments: links.rows.map((row) => ({ botId: String(row.bot_id), skillId: String(row.skill_id) })),
  };
}

export async function assignedSkills(botId: string): Promise<Skill[]> {
  const { rows } = await (await db()).execute({
    sql: "SELECT data FROM skills JOIN agent_skills ON skills.id = skill_id WHERE bot_id = ? ORDER BY skills.id",
    args: [botId],
  });
  return rows.map((row) => JSON.parse(String(row.data)) as Skill);
}

export function skillAllows(skills: Skill[], name: string) {
  if (!skills.length) return true;
  const feature: SkillTool | undefined = toolFeature(name) ??
    (/^(mcp_|COMPOSIO_)/.test(name) ? "connections" : undefined);
  return feature !== undefined && skills.some((skill) => skill.tools.includes(feature));
}

export const skillSignature = (skills: Skill[]) => JSON.stringify(skills);

export async function saveSkill(input: unknown, id?: string): Promise<Skill> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new InputError("Enter a name, instructions, and valid capabilities and tools.");
  const skill: Skill = {
    ...parsed.data, id: id ?? randomUUID(), updatedAt: new Date().toISOString(),
    tools: [...new Set(parsed.data.tools)], capabilities: [...new Set(parsed.data.capabilities)],
  };
  const key = skill.name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  const client = await db();
  const result = await client.execute(id ? {
    sql: `UPDATE OR IGNORE skills SET name_key = ?, data = ? WHERE id = ?`,
    args: [key, JSON.stringify(skill), id],
  } : {
    sql: "INSERT OR IGNORE INTO skills (id, name_key, data) VALUES (?, ?, ?)",
    args: [skill.id, key, JSON.stringify(skill)],
  });
  if (!result.rowsAffected) throw new InputError("Skill was deleted or its name is already in use.");
  return skill;
}

export async function setAgentSkills(botId: string, skillIds: unknown) {
  const result = z.array(z.uuid()).max(4).safeParse(skillIds);
  if (!result.success || !await getBot(botId)) throw new InputError("Choose an existing bot and up to four skills.");
  const ids = [...new Set(result.data)];
  const client = await db();
  const known = new Set((await client.execute("SELECT id FROM skills")).rows.map((row) => String(row.id)));
  if (ids.some((id) => !known.has(id))) throw new InputError("A selected skill no longer exists.");
  await client.batch([
    { sql: "DELETE FROM agent_skills WHERE bot_id = ?", args: [botId] },
    ...ids.map((id) => ({
      sql: "INSERT INTO agent_skills (bot_id, skill_id) SELECT bots.id, skills.id FROM bots CROSS JOIN skills WHERE bots.id = ? AND skills.id = ?",
      args: [botId, id],
    })),
  ], "write");
}

export async function deleteSkill(id: string) {
  await (await db()).batch([
    { sql: "DELETE FROM agent_skills WHERE skill_id = ?", args: [id] },
    { sql: "DELETE FROM skills WHERE id = ?", args: [id] },
  ], "write");
}
