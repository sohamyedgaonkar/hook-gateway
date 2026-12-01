import type { SkillManifest } from "./manifest.js";

export const CATALOG: SkillManifest[] = [
  {
    name: "hook-browser",
    title: "Browser control",
    description: "Read and act on pages in the user's Chrome through the Hook extension.",
    instructions: "Use search or fetch first for public pages. Use the browser only for signed-in or interactive pages. Each tab needs approval; stop on sign-in walls and hand off to the user.",
    tools: ["browser"],
    version: 1,
  },
  {
    name: "inbox-triage",
    title: "Inbox triage",
    description: "Summarize unread mail and propose replies for approval.",
    instructions: "List unread messages, group by urgency, and draft replies. Never send without approval.",
    tools: ["gmail_search", "gmail_read", "gmail_draft"],
    version: 1,
  },
  {
    name: "issue-groomer",
    title: "Issue groomer",
    description: "Review open Jira issues and suggest priorities.",
    instructions: "Search open issues, flag stale or unassigned ones, and propose comments for approval.",
    tools: ["jira_search", "jira_get_issue"],
    version: 1,
  },
  {
    name: "meeting-prep",
    title: "Meeting prep",
    description: "Gather recent threads about an attendee or topic before a meeting.",
    instructions: "Search mail for the topic, summarize the last exchanges, list open questions.",
    tools: ["gmail_search", "gmail_read"],
    version: 1,
  },
  {
    name: "screen-explainer",
    title: "Screen explainer",
    description: "Explain what is on screen and suggest next steps.",
    instructions: "Look at the current screen and explain it plainly, then offer next actions.",
    tools: [],
    version: 1,
  },
];
