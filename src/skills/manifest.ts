export const MAX_SKILL_BYTES = 16 * 1024;
export const FORBIDDEN_TOOLS = new Set(["shell", "run_shell", "delete_file", "sudo", "eval"]);
const NAME_RE = /^[a-z][a-z0-9-]{2,39}$/;

export interface SkillVariable {
  name: string;
  type: "string" | "email" | "url" | "path" | "person" | "project" | "date";
  description: string;
  required?: boolean;
  example?: string;
}

export interface SkillTriggers {
  apps?: string[];
  domains?: string[];
  keywords?: string[];
  intent_patterns?: string[];
}

export interface SkillManifest {
  name: string;
  title: string;
  description: string;
  instructions: string;
  tools: string[];
  version: number;
  category?: string;
  tags?: string[];
  variables?: SkillVariable[];
  triggers?: SkillTriggers;
}

const VALID_VAR_TYPES = new Set(["string", "email", "url", "path", "person", "project", "date"]);
const VAR_NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;

function sanitizeVariables(raw: unknown): SkillVariable[] {
  if (!Array.isArray(raw)) return [];
  const out: SkillVariable[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_") : "";
    if (!VAR_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    const type = typeof obj.type === "string" && VALID_VAR_TYPES.has(obj.type) ? (obj.type as SkillVariable["type"]) : "string";
    const description = typeof obj.description === "string" ? obj.description.trim().slice(0, 160) : name.replace(/_/g, " ");
    const v: SkillVariable = { name, type, description, required: obj.required !== false };
    if (typeof obj.example === "string" && obj.example.trim()) v.example = obj.example.trim().slice(0, 80);
    out.push(v);
    if (out.length >= 12) break;
  }
  return out;
}

function sanitizeTriggers(raw: unknown): SkillTriggers | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const list = (k: string) =>
    Array.isArray(obj[k])
      ? [...new Set((obj[k] as unknown[]).filter((x): x is string => typeof x === "string").map((s) => s.trim().toLowerCase()).filter(Boolean))].slice(0, 12)
      : [];
  const apps = list("apps");
  const domains = list("domains");
  const keywords = list("keywords");
  const intent_patterns = list("intent_patterns");
  if (!apps.length && !domains.length && !keywords.length && !intent_patterns.length) return undefined;
  return {
    ...(apps.length ? { apps } : {}),
    ...(domains.length ? { domains } : {}),
    ...(keywords.length ? { keywords } : {}),
    ...(intent_patterns.length ? { intent_patterns } : {}),
  };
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
  const variables = sanitizeVariables(m.variables);
  const triggers = sanitizeTriggers(m.triggers);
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
  if (variables.length) manifest.variables = variables;
  if (triggers) manifest.triggers = triggers;
  return { ok: true, manifest };
}
