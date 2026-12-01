/** Names a task thread and writes the short "on it" cue shown or spoken when it launches. Deterministic, no model call. */

export type LaunchSource = "voice" | "text";

export interface LaunchRequest {
  userPrompt: string;
  isFreshThread: boolean;
  launchSource: LaunchSource;
}

export interface LaunchResult {
  spokenStartCue: string | null;
  textStartCue: string | null;
  title: string | null;
}

export interface ThreadLabeler {
  launch(request: LaunchRequest): Promise<LaunchResult>;
  title(prompt: string): Promise<string>;
}

const FALLBACK_TITLE = "New task";
const MAX_TITLE = 60;
const POLITE_PREFIX = /^(?:(?:hey|hi|hello|ok|okay|so|um|uh)[\s,]+)*(?:(?:please|kindly)[\s,]+)*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|i\s+(?:want|need)\s+you\s+to\s+|i(?:'d|\s+would)\s+like\s+you\s+to\s+)?(?:please[\s,]+)?/i;

export function titleFromPrompt(prompt: string): string {
  const flattened = prompt.replace(/\s+/g, " ").trim();
  const firstSentence = flattened.split(/(?<=[.!?。！？])\s+/)[0] ?? "";
  const stripped = firstSentence.replace(POLITE_PREFIX, "").replace(/[\s.!?,;:。！？]+$/u, "").trim();
  if (!/[\p{L}\p{N}]/u.test(stripped)) return FALLBACK_TITLE;

  const capitalised = stripped.charAt(0).toUpperCase() + stripped.slice(1);
  if (capitalised.length <= MAX_TITLE) return capitalised;
  const cut = capitalised.slice(0, MAX_TITLE);
  const lastSpace = cut.lastIndexOf(" ");
  const atWord = lastSpace > MAX_TITLE / 2 ? cut.slice(0, lastSpace) : cut;
  return `${atWord.replace(/[\s,;:]+$/, "")}…`;
}

const FRESH_CUES = ["On it.", "Got it, starting now.", "Sure, I'll take care of that.", "Working on it."];
const FOLLOW_UP_CUES = ["Got it, adding that.", "Okay, updating the task.", "Noted, picking that up."];

/** Small stable hash so a prompt always gets the same cue (no flicker on retry, easy to test). */
function pick(options: string[], seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0;
  return options[h % options.length];
}

export class HeuristicThreadLabeler implements ThreadLabeler {
  async launch({ userPrompt, isFreshThread, launchSource }: LaunchRequest): Promise<LaunchResult> {
    const cue = pick(isFreshThread ? FRESH_CUES : FOLLOW_UP_CUES, userPrompt);
    return {
      spokenStartCue: launchSource === "voice" ? cue : null,
      textStartCue: cue,
      title: isFreshThread ? titleFromPrompt(userPrompt) : null,
    };
  }

  async title(prompt: string): Promise<string> {
    return titleFromPrompt(prompt);
  }
}
