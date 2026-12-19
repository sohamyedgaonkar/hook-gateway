export const MAX_SKILL_BYTES = 16 * 1024;
export const FORBIDDEN_TOOLS = new Set(["shell", "run_shell", "delete_file", "sudo", "eval"]);
const NAME_RE = /^[a-z][a-z0-9-]{2,39}$/;

export interface SkillManifest {
  name: string;
  title: string;
  description: string;
  instructions: string;
  tools: string[];
  version: number;
  category?: string;
  tags?: string[];
}

export function validateManifest(input: unknown): { ok: true; manifest: SkillManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const m = (input ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof m[k] === "string" ? (m[k] as string).trim() : "");
  const name = str("name");
  const title = str("title");
  const description = str("description");
  const instructions = str("instructions");
  const category = str("category");
  const tools = Array.isArray(m.tools) ? m.tools : [];
  const rawTags = Array.isArray(m.tags) ? m.tags : [];
  if (!NAME_RE.test(name)) errors.push("name must be 3-40 chars: lowercase letters, digits, hyphens");
  if (!title) errors.push("title required");
  if (!description) errors.push("description required");
  if (!instructions) errors.push("instructions required");
  if (!tools.every((t) => typeof t === "string")) errors.push("tools must be strings");
  if (!rawTags.every((t) => typeof t === "string")) errors.push("tags must be strings");
  const toolList = tools.filter((t): t is string => typeof t === "string").map((t) => t.trim()).filter(Boolean);
  const tagList = rawTags.filter((t): t is string => typeof t === "string").map((t) => t.trim()).filter(Boolean);
  for (const t of toolList) if (FORBIDDEN_TOOLS.has(t)) errors.push(`tool not allowed: ${t}`);
  if (Buffer.byteLength(JSON.stringify(input ?? {})) > MAX_SKILL_BYTES) errors.push(`skill exceeds ${MAX_SKILL_BYTES} bytes`);
  if (errors.length) return { ok: false, errors };
  const manifest: SkillManifest = {
    name,
    title,
    description,
    instructions,
    tools: [...new Set(toolList)],
    version: typeof m.version === "number" ? m.version : 1,
  };
  if (category) manifest.category = category;
  if (tagList.length) manifest.tags = [...new Set(tagList)];
  return { ok: true, manifest };
}
