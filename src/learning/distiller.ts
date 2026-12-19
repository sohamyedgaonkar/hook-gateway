import crypto from "node:crypto";
import { ProviderRouter } from "../providers/router.js";
import { DEFAULT_BRAIN_MODEL } from "../policy/modelCatalog.js";
import { CATALOG } from "../skills/catalog.js";
import { validateManifest, type SkillTriggers, type SkillVariable } from "../skills/manifest.js";
import {
  getCreationByName,
  listCreations,
  MAX_CREATIONS,
  putCreation,
  type Creation,
} from "../skills/store.js";
import { syncUserMemoryMarkdown } from "../routes/memory.js";
import {
  emptyProfileData,
  sharedLearningStore,
  type LearningSignal,
  type LearningStore,
  type PortfolioSource,
  type UserProfileData,
  type UserProfileRecord,
} from "./learningStore.js";

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "have", "about", "user", "using", "open", "work", "task", "hook", "please", "want", "need",
]);

function dedupeStrings(items: string[], max = 20): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = raw.trim().replace(/\s+/g, " ");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean.slice(0, 140));
    if (out.length >= max) break;
  }
  return out;
}

export function renderProfileMarkdown(p: UserProfileData): string {
  const lines: string[] = ["# About the User"];
  if (p.name) lines.push(`- Name: ${p.name}`);
  if (p.role || p.company) {
    const parts = [p.role, p.company ? `at ${p.company}` : ""].filter(Boolean);
    lines.push(`- Role: ${parts.join(" ")}`);
  }
  if (p.bio) lines.push(`- Summary: ${p.bio}`);
  if (p.skills_and_stack.length) lines.push(`\n## Skills & Stack\n${p.skills_and_stack.map((x) => `- ${x}`).join("\n")}`);
  if (p.projects.length) lines.push(`\n## Projects & Portfolio\n${p.projects.map((x) => `- ${x}`).join("\n")}`);
  if (p.top_apps.length) lines.push(`\n## Daily Tools & Apps\n${p.top_apps.map((x) => `- ${x}`).join("\n")}`);
  if (p.communication_style.length) lines.push(`\n## Style & Preferences\n${p.communication_style.map((x) => `- ${x}`).join("\n")}`);
  if (p.recurring_workflows.length) lines.push(`\n## Recurring Workflows\n${p.recurring_workflows.map((x) => `- ${x}`).join("\n")}`);
  if (p.public_highlights.length) lines.push(`\n## Public Profile Highlights\n${p.public_highlights.map((x) => `- ${x}`).join("\n")}`);
  return lines.join("\n").trim();
}

export function mergeProfileData(base: UserProfileData, patch: Partial<UserProfileData>): UserProfileData {
  return {
    name: patch.name?.trim() || base.name,
    role: patch.role?.trim() || base.role,
    company: patch.company?.trim() || base.company,
    bio: patch.bio?.trim() || base.bio,
    skills_and_stack: dedupeStrings([...(base.skills_and_stack ?? []), ...(patch.skills_and_stack ?? [])], 25),
    projects: dedupeStrings([...(base.projects ?? []), ...(patch.projects ?? [])], 20),
    top_apps: dedupeStrings([...(base.top_apps ?? []), ...(patch.top_apps ?? [])], 15),
    communication_style: dedupeStrings([...(base.communication_style ?? []), ...(patch.communication_style ?? [])], 15),
    recurring_workflows: dedupeStrings([...(base.recurring_workflows ?? []), ...(patch.recurring_workflows ?? [])], 20),
    public_highlights: dedupeStrings([...(base.public_highlights ?? []), ...(patch.public_highlights ?? [])], 15),
  };
}

interface CandidateSkill {
  name: string;
  title: string;
  description: string;
  instructions: string;
  category?: string;
  tools: string[];
  variables: SkillVariable[];
  triggers: SkillTriggers;
  occurrences: number;
  confidence: number;
}

/** Ensures concrete emails never stay hardcoded inside auto-learned skill instructions. */
function parameterizeEmails(text: string, variables: SkillVariable[]): { text: string; variables: SkillVariable[] } {
  const vars = [...variables];
  let out = text;
  if (EMAIL_RE.test(out)) {
    out = out.replace(EMAIL_RE, "{{recipient}}");
    if (!vars.some((v) => v.name === "recipient")) {
      vars.unshift({
        name: "recipient",
        type: "email",
        description: "Person or email address to contact for this task",
        required: true,
      });
    }
  }
  return { text: out, variables: vars };
}

function slugify(raw: string): string {
  let s = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!s) s = "learned-workflow";
  if (!/^[a-z]/.test(s)) s = `s-${s}`;
  if (s.length < 3) s = `${s}-skill`;
  return s.slice(0, 40).replace(/-+$/, "");
}

function signalActionKey(s: LearningSignal): string | null {
  const text = `${s.summary} ${s.domain ?? ""} ${s.appBundleId ?? ""}`.toLowerCase();
  if (/\b(email|mail|reply|draft|inbox|gmail|outlook)\b/.test(text)) return "email-outreach";
  if (/\b(pull request|\bpr\b|github|code review|commit|diff|merge)\b/.test(text)) return "code-review-workflow";
  if (/\b(deploy|vercel|release|ship|build)\b/.test(text)) return "project-deploy-workflow";
  if (/\b(jira|linear|ticket|issue|sprint|backlog|triage)\b/.test(text)) return "issue-triage-workflow";
  if (/\b(meeting|calendar|agenda|standup|prep|notes)\b/.test(text)) return "meeting-prep-workflow";
  if (/\b(slack|teams|message|dm|chat|post)\b/.test(text)) return "team-update-message";
  if (/\b(doc|report|summary|brief|proposal|notion)\b/.test(text)) return "document-drafting";
  // Generic cluster by domain or app when repeated
  if (s.domain) return slugify(`workflow-${s.domain.split(".")[0]}`);
  if (s.entities && typeof s.entities.workflow_key === "string") return slugify(s.entities.workflow_key);
  return null;
}

/** Deterministic fallback synthesizer when LLM distillation is unavailable or in mock test mode. */
function heuristicSynthesize(
  signals: LearningSignal[],
  portfolio: PortfolioSource[],
): { profilePatch: Partial<UserProfileData>; skills: CandidateSkill[] } {
  const apps: string[] = [];
  const projects: string[] = [];
  const stack: string[] = [];
  const highlights: string[] = [];
  const workflows: string[] = [];
  const clusters = new Map<string, LearningSignal[]>();

  for (const src of portfolio) {
    if (src.kind === "local_folder" && src.label) projects.push(src.label);
    if (src.digestSummary) {
      if (src.kind === "web_query" || src.kind === "url") highlights.push(src.digestSummary.slice(0, 140));
      const techMatches = src.digestSummary.match(/\b(TypeScript|Swift|Python|Rust|React|Next\.js|Node\.js|PostgreSQL|Docker|Go|C#|\.NET|Kubernetes)\b/gi);
      if (techMatches) stack.push(...techMatches);
    }
  }

  for (const s of signals) {
    if (s.appBundleId) apps.push(s.appBundleId.split(".").pop() || s.appBundleId);
    if (s.domain) apps.push(s.domain);
    if (s.entities && typeof s.entities.project === "string") projects.push(s.entities.project);
    if (s.kind === "web_enrichment" && s.summary) highlights.push(s.summary.slice(0, 140));
    if (s.kind === "portfolio" && s.summary) projects.push(s.summary.slice(0, 120));

    if (s.kind === "interaction" || s.kind === "activity") {
      const key = signalActionKey(s);
      if (key) {
        const list = clusters.get(key) ?? [];
        list.push(s);
        clusters.set(key, list);
      }
    }
  }

  const skills: CandidateSkill[] = [];
  for (const [key, group] of clusters.entries()) {
    const isMultiStep = group.some((g) => Boolean(g.entities?.multi_step) || Number(g.entities?.step_count ?? 0) >= 3);
    // Agreed rule: learn after 2+ similar occurrences or 1 explicit multi-step workflow.
    if (group.length < 2 && !isMultiStep) continue;

    const triggerApps = dedupeStrings(group.map((g) => g.appBundleId ?? "").filter(Boolean), 6).map((x) => x.toLowerCase());
    const triggerDomains = dedupeStrings(group.map((g) => g.domain ?? "").filter(Boolean), 6).map((x) => x.toLowerCase());

    const keywordCounts = new Map<string, number>();
    for (const g of group) {
      for (const word of g.summary.toLowerCase().split(/[^a-z0-9]+/)) {
        if (word.length < 3 || STOPWORDS.has(word)) continue;
        keywordCounts.set(word, (keywordCounts.get(word) ?? 0) + 1);
      }
    }
    const keywords = [...keywordCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([w]) => w);

    const candidate = buildParameterizedTemplate(key, group, triggerApps, triggerDomains, keywords);
    skills.push(candidate);
    workflows.push(`${candidate.title} (${group.length}x observed)`);
  }

  return {
    profilePatch: {
      top_apps: dedupeStrings(apps, 12),
      projects: dedupeStrings(projects, 15),
      skills_and_stack: dedupeStrings(stack, 20),
      public_highlights: dedupeStrings(highlights, 10),
      recurring_workflows: dedupeStrings(workflows, 15),
    },
    skills,
  };
}

function buildParameterizedTemplate(
  key: string,
  group: LearningSignal[],
  apps: string[],
  domains: string[],
  keywords: string[],
): CandidateSkill {
  const occurrences = group.length;
  const confidence = Math.min(0.95, 0.55 + occurrences * 0.12);
  const examples = group.slice(0, 3).map((g) => g.summary.replace(EMAIL_RE, "{{recipient}}"));

  switch (key) {
    case "email-outreach":
      return {
        name: "learned-email-workflow",
        title: "Email Follow-Up & Drafting",
        description: "Drafts or sends an email in the user's tone using runtime recipient and topic variables.",
        category: "Learned",
        tools: ["gmail_search", "gmail_read", "gmail_draft"],
        variables: [
          { name: "recipient", type: "email", description: "Target person or email address (never reuse a past contact automatically)", required: true },
          { name: "topic", type: "string", description: "Subject or goal of the email", required: true },
          { name: "context_thread", type: "string", description: "Optional prior thread or reference context", required: false },
        ],
        triggers: {
          apps: apps.length ? apps : ["com.apple.mail"],
          domains: domains.length ? domains : ["mail.google.com", "outlook.live.com", "outlook.office.com"],
          keywords: dedupeStrings(["email", "reply", "draft", "mail", ...keywords], 8),
        },
        instructions: [
          "1. Identify `{{recipient}}` and `{{topic}}` from the active screen or ask the user if either is unclear. Never assume the recipient is the same person as a previous email.",
          "2. If `{{context_thread}}` is relevant, search recent messages with `{{recipient}}` to match prior context.",
          "3. Draft a concise email in the user's natural tone. Always save as a draft or ask for explicit confirmation before sending.",
          `Observed pattern examples: ${examples.join(" | ")}`,
        ].join("\n"),
        occurrences,
        confidence,
      };
    case "code-review-workflow":
      return {
        name: "learned-pr-review",
        title: "Pull Request & Diff Review",
        description: "Reviews changes in any active repository or pull request for bugs and risks.",
        category: "Learned",
        tools: ["browser", "read", "bash"],
        variables: [
          { name: "repo", type: "project", description: "Target repository or project folder", required: true },
          { name: "pr_or_branch", type: "string", description: "Pull request URL, number, or git branch to inspect", required: false },
        ],
        triggers: {
          apps,
          domains: domains.length ? domains : ["github.com", "gitlab.com"],
          keywords: dedupeStrings(["pull request", "pr", "diff", "review", ...keywords], 8),
        },
        instructions: [
          "1. Bind `{{repo}}` and `{{pr_or_branch}}` from the currently open browser tab or workspace.",
          "2. Inspect the diff, highlight high-confidence bugs, edge cases, and missing tests, and keep style nitpicks brief.",
          "3. Ask before posting any review comment or approving externally.",
        ].join("\n"),
        occurrences,
        confidence,
      };
    case "issue-triage-workflow":
      return {
        name: "learned-issue-triage",
        title: "Issue & Sprint Triage",
        description: "Searches, prioritizes, or updates issues in the user's active tracker.",
        category: "Learned",
        tools: ["jira_search", "jira_get_issue", "browser"],
        variables: [
          { name: "project", type: "project", description: "Board, team, or project key", required: true },
          { name: "issue_query", type: "string", description: "Filter, assignee, or issue identifier", required: false },
        ],
        triggers: {
          apps,
          domains: domains.length ? domains : ["linear.app", "atlassian.net"],
          keywords: dedupeStrings(["issue", "ticket", "jira", "linear", "sprint", ...keywords], 8),
        },
        instructions: [
          "1. Resolve `{{project}}` and `{{issue_query}}` from the current page or user prompt.",
          "2. Summarize blockers, priorities, and recommended status changes before mutating any issue.",
        ].join("\n"),
        occurrences,
        confidence,
      };
    case "team-update-message":
      return {
        name: "learned-team-message",
        title: "Team Chat & Status Update",
        description: "Composes a concise update for a specified channel or teammate.",
        category: "Learned",
        tools: ["browser"],
        variables: [
          { name: "recipient_or_channel", type: "person", description: "Target teammate or channel (resolve fresh each time)", required: true },
          { name: "update_topic", type: "string", description: "Key message or status points to share", required: true },
        ],
        triggers: {
          apps,
          domains: domains.length ? domains : ["app.slack.com", "teams.microsoft.com"],
          keywords: dedupeStrings(["slack", "message", "update", "status", ...keywords], 8),
        },
        instructions: [
          "1. Confirm `{{recipient_or_channel}}` and `{{update_topic}}` for the current context—never reuse a prior recipient blindly.",
          "2. Draft a concise message matching the user's tone and confirm before posting.",
        ].join("\n"),
        occurrences,
        confidence,
      };
    default: {
      const niceTitle = key
        .split("-")
        .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
        .join(" ");
      return {
        name: slugify(`learned-${key}`),
        title: niceTitle,
        description: `Reusable workflow learned from ${occurrences} repeated tasks.`,
        category: "Learned",
        tools: domains.length ? ["browser"] : [],
        variables: [
          { name: "target", type: "string", description: "Specific item, project, person, or document for this run", required: true },
          { name: "goal", type: "string", description: "Desired outcome for this occurrence", required: false },
        ],
        triggers: { apps, domains, keywords },
        instructions: [
          "1. Identify `{{target}}` and `{{goal}}` from the active window, tab, or user request rather than reusing entities from past runs.",
          `2. Follow the user's established pattern (${examples.join(" | ")}).`,
          "3. Confirm before external sends, publications, or destructive actions.",
        ].join("\n"),
        occurrences,
        confidence,
      };
    }
  }
}

async function llmDistill(
  existingProfile: UserProfileData,
  signals: LearningSignal[],
  portfolio: PortfolioSource[],
  existingLearnedNames: string[],
): Promise<{ profilePatch: Partial<UserProfileData>; skills: CandidateSkill[] } | null> {
  if (process.env.HOOK_MOCK_UPSTREAM === "true") return null;
  const prompt = [
    "You are Hook's background personal learning distiller.",
    "Given a user's existing profile, portfolio digests, and recent desktop/interaction observations:",
    "1) Extract durable updates to the user's profile (role, stack, projects, top_apps, communication_style, recurring_workflows, public_highlights).",
    "2) Identify recurring tasks (2+ similar occurrences or 1 explicit multi-step workflow) and synthesize reusable, PARAMETERIZED skills.",
    "CRITICAL VARIABLE RULE: NEVER hardcode specific people, emails, recipients, PR numbers, file paths, or one-off subjects into a skill. Replace them with typed variables like {{recipient}}, {{project}}, {{topic}}, {{repo}} in `instructions` and declare each one in `variables`.",
    "Return ONLY valid JSON with shape:",
    `{"profilePatch":{"name?":"","role?":"","company?":"","bio?":"","skills_and_stack":[],"projects":[],"top_apps":[],"communication_style":[],"recurring_workflows":[],"public_highlights":[]},"skills":[{"name":"lowercase-slug","title":"","description":"","instructions":"","category":"Learned","tools":[],"variables":[{"name":"recipient","type":"email","description":"","required":true}],"triggers":{"apps":[],"domains":[],"keywords":[]},"occurrences":2,"confidence":0.8}]}`,
    "",
    `Existing profile: ${JSON.stringify(existingProfile)}`,
    `Existing learned skill slugs (reuse slug to refine instead of duplicating): ${JSON.stringify(existingLearnedNames)}`,
    `Portfolio sources: ${JSON.stringify(portfolio.map((p) => ({ kind: p.kind, label: p.label, value: p.value, digest: p.digestSummary.slice(0, 300) })))}`,
    `Recent observations (${signals.length}): ${JSON.stringify(signals.slice(0, 40).map((s) => ({ kind: s.kind, summary: s.summary, app: s.appBundleId, domain: s.domain, entities: s.entities })))}`,
  ].join("\n");

  try {
    let raw = "";
    for await (const chunk of ProviderRouter.shared.routeTurn({ model: DEFAULT_BRAIN_MODEL, prompt })) {
      if (chunk.event === "delta" && typeof chunk.data?.text === "string") {
        raw += chunk.data.text;
      }
    }
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]) as { profilePatch?: Partial<UserProfileData>; skills?: CandidateSkill[] };
    return {
      profilePatch: parsed.profilePatch ?? {},
      skills: Array.isArray(parsed.skills) ? parsed.skills : [],
    };
  } catch {
    return null;
  }
}

export interface ReconcileResult {
  profile: UserProfileRecord;
  processedSignals: number;
  learnedSkills: Creation[];
}

/**
 * Distills pending learning signals + portfolio digests into:
 * - an updated, always-synced user profile (also mirrored into /me/memory),
 * - parameterized auto-learned skills (with typed variables and live triggers),
 * - and truncates/prunes inferred raw signals.
 */
export async function reconcileUserLearning(
  userId: string,
  store: LearningStore = sharedLearningStore,
): Promise<ReconcileResult> {
  const [existingProfileRec, pendingSignals, portfolio, existingCreations] = await Promise.all([
    store.getProfile(userId),
    store.listPendingSignals(userId, 100),
    store.listPortfolioSources(userId),
    listCreations(userId),
  ]);

  const baseProfile = existingProfileRec?.profileJson ?? emptyProfileData();
  const learnedNames = existingCreations.filter((c) => c.origin === "learned").map((c) => c.manifest.name);

  const llmOut = pendingSignals.length > 0 || portfolio.length > 0
    ? await llmDistill(baseProfile, pendingSignals, portfolio, learnedNames)
    : null;
  const distilled = llmOut ?? heuristicSynthesize(pendingSignals, portfolio);

  const mergedProfile = mergeProfileData(baseProfile, distilled.profilePatch);
  const markdown = renderProfileMarkdown(mergedProfile);
  const savedProfile = await store.saveProfile(userId, mergedProfile, markdown);
  syncUserMemoryMarkdown(userId, markdown);

  const upsertedSkills: Creation[] = [];
  const catalogNames = new Set(CATALOG.map((s) => s.name));
  let currentCount = existingCreations.length;

  for (const cand of distilled.skills) {
    const slug = slugify(cand.name);
    if (catalogNames.has(slug)) continue;

    const existing = await getCreationByName(userId, slug);
    // Respect user mute: never overwrite or re-enable a muted skill.
    if (existing?.muted || existing?.status === "muted") continue;
    // Never overwrite a user-authored skill with an auto-learned one.
    if (existing && existing.origin !== "learned") continue;
    if (!existing && currentCount >= MAX_CREATIONS) continue;

    const scrubbed = parameterizeEmails(cand.instructions, cand.variables ?? []);
    const validation = validateManifest({
      name: slug,
      title: cand.title,
      description: cand.description,
      instructions: scrubbed.text,
      tools: cand.tools ?? [],
      category: cand.category ?? "Learned",
      variables: scrubbed.variables,
      triggers: cand.triggers,
    });
    if (!validation.ok) continue;

    const creation: Creation = {
      id: existing?.id ?? crypto.randomUUID(),
      manifest: validation.manifest,
      status: existing?.status === "saved" ? "saved" : "learned",
      updatedAt: Date.now(),
      origin: "learned",
      variables: validation.manifest.variables ?? [],
      triggers: validation.manifest.triggers,
      occurrences: Math.max((existing?.occurrences ?? 0) + (cand.occurrences ?? 1), cand.occurrences ?? 1),
      confidence: Math.max(existing?.confidence ?? 0, cand.confidence ?? 0.7),
      muted: false,
      lastOfferedAt: existing?.lastOfferedAt ?? null,
    };
    const saved = await putCreation(userId, creation);
    if (!existing) currentCount++;
    upsertedSkills.push(saved);
  }

  if (pendingSignals.length > 0) {
    await store.markSignalsInferredAndTruncate(userId, pendingSignals.map((s) => s.id));
  }

  return {
    profile: savedProfile,
    processedSignals: pendingSignals.length,
    learnedSkills: upsertedSkills,
  };
}

const inFlightUsers = new Set<string>();

/** Fire-and-forget background reconciliation per user, deduplicated so concurrent bursts coalesce. */
export function scheduleUserReconcile(userId: string): void {
  if (inFlightUsers.has(userId)) return;
  inFlightUsers.add(userId);
  void reconcileUserLearning(userId)
    .catch((err) => console.warn("[learning] background reconcile failed:", err instanceof Error ? err.message : err))
    .finally(() => inFlightUsers.delete(userId));
}

/** Periodic background cron reconciling all users with pending learning signals. */
export function startLearningCron(intervalMs = 15 * 60 * 1000): NodeJS.Timeout {
  const timer = setInterval(async () => {
    try {
      const users = await sharedLearningStore.listUsersWithPendingSignals(25);
      for (const uid of users) scheduleUserReconcile(uid);
    } catch (err) {
      console.warn("[learning] cron tick failed:", err instanceof Error ? err.message : err);
    }
  }, intervalMs);
  timer.unref();
  return timer;
}
