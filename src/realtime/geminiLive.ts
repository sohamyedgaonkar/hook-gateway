/**
 * Gemini Live adapter. Clients speak one provider-neutral protocol (the OpenAI Realtime event names, PCM16 mono at
 * 24 kHz in both directions); this module translates it to and from Gemini's BidiGenerateContent protocol so the
 * gateway can serve realtime voice from either provider.
 */

import { WebSocket } from "ws";
import { config } from "../config.js";
import { googleTokens, vertexSettings } from "../providers/googleAuth.js";
import { GEMINI_VOICES } from "./geminiSpeech.js";

/** Which upstream serves realtime voice: an explicit setting wins, otherwise OpenAI when keyed, else Gemini. */
export function realtimeProvider(): "openai" | "gemini" {
  const choice = config.realtime.provider;
  if (choice === "openai" || choice === "gemini") return choice;
  return config.providers.openai.apiKey ? "openai" : "gemini";
}

export const LIVE_AUDIO_MIME = "audio/pcm;rate=24000";

export interface AdapterIo {
  toUpstream: (frame: string) => void;
  toClient: (frame: string) => void;
  canSendGuideFrame?: () => boolean;
}

export interface FrameAdapter {
  fromClient: (text: string) => void;
  fromUpstream: (text: string) => void;
}

export interface LiveSettings {
  model: string;
  defaultVoice: string;
  /** Vertex publisher-model path, or null for AI Studio. */
  modelPath: string;
}

/** Lets a voice conversation hand real work (files, web, apps, on-screen drawing & UI highlighting) to the background agent. */
export const RUN_TASK_TOOL = {
  name: "run_task",
  description: "Start a background agent for a task that needs the user's connected accounts (Gmail, Google Calendar, Google Drive/Docs/Sheets, Outlook, OneDrive/Excel, Jira, GitHub, Spotify, custom MCP servers), computer, files or apps, deep multi-step research, step-by-step narrated explanations with diagrams or 3D models (speaking while drawing), adding/editing details on a drawing, or highlighting, circling or pointing out UI on the user's screen. Always call this when the user asks about their email, calendar, Drive/Docs/Sheets, or other connected services, or asks you to explain and draw/show something step by step (say only a short 1-sentence handoff instead of explaining it verbally yourself). Returns immediately; the agent draws and speaks in sync. To add details to, change or build on an earlier drawing or agent task (even one that has finished), set continue_from: the agent gets that earlier task and its result along with the new instruction. A task that is still running just receives the instruction.",
  parameters: { type: "OBJECT", properties: { task: { type: "STRING", description: "What the agent should do, in the user's words." }, continue_from: { type: "STRING", description: "A few words naming the earlier agent task this continues, such as 'monalisa', or 'last' for the most recent. Leave out for a new, unrelated task." } }, required: ["task"] },
};

/** Lets the voice model set up a task that runs by itself once a day, after the user agreed to it. */
export const SCHEDULE_DAILY_TASK_TOOL = {
  name: "schedule_daily_task",
  description:
    "Set up a background task that runs by itself the first time the user is online each day and tells them the summary. Call this only after the user has said yes to your offer to set it up; never create one without their yes, never for a one-off question. The first run is tomorrow.",
  parameters: {
    type: "OBJECT",
    properties: {
      topic: { type: "STRING", description: "A short label of up to 40 characters, such as 'Tech news'." },
      task: { type: "STRING", description: "What the daily agent should do each day, written as clear instructions, for example: Find today's most important tech news and summarise the main headlines." },
    },
    required: ["topic", "task"],
  },
};

/** Lets the voice model look at the user's screen on demand; the client answers with a text description of the window. */
export const LOOK_AT_SCREEN_TOOL = {
  name: "look_at_screen",
  description:
    "Read current controls and desktop text. For colors or other appearance questions, call this for a fresh look even if recent screen text is available. Only the optional attached image shows appearance, and only inside one foreground window. Base visual claims on what you can distinguish in that image, not OCR, control names, typical themes or a previous frame. If visualEvidence is text_only or the target isn't visible in the image, say you can't verify its appearance. If they ask to highlight, circle, point out, or visually draw on screen, call run_task instead.",
  parameters: {
    type: "OBJECT",
    properties: {
      app: { type: "STRING", description: "Optional app name to outline instead of the front app, for example Chrome or Edge." },
      include_text: { type: "BOOLEAN", description: "Read the text on the whole screen too. Defaults to true; set false for a quicker look at just the window's controls." },
    },
  },
};

const SHARED_DISPLAY_GUIDANCE = "Request frames from the client's existing user-approved display only when the task needs visual context, never for ordinary questions. The request does not grant access or prove a frame was received. Give spoken guidance using only what is visible in the latest frame. Do not request OCR or accessibility (AX) data, invent pointer locations, or claim to see the display before a frame is visible.";
const REQUEST_SHARED_DISPLAY_TOOL = {
  name: "request_shared_display",
  description: SHARED_DISPLAY_GUIDANCE,
  parameters: { type: "OBJECT", properties: {} },
};

const GUIDE_STEP_PROPERTIES = {
  find: { type: "STRING", description: "The exact name of the spot as look_at_screen shows it: a control's label, or the name of a whole area such as a tool window or panel. Hook finds it among the app's real controls and the text on screen, so prefer this over coordinates. To mark an area use the area's own name, not text inside it." },
  x: { type: "NUMBER", description: "Only if find is not possible: x of the spot's centre in screen points from the top-left of the main display." },
  y: { type: "NUMBER", description: "Only if find is not possible: y of the spot's centre in screen points from the top-left of the main display." },
  width: { type: "NUMBER", description: "Optional width of the spot in points." },
  height: { type: "NUMBER", description: "Optional height of the spot in points." },
  label: { type: "STRING", description: "A short label shown next to the spot, 1 to 5 words." },
  mark: { type: "STRING", description: "How to mark it: circle (default), underline, box, arrow or none." },
  say: { type: "STRING", description: "One short sentence for this step, for example: This is the Terminal button, click it to open the terminal. Hook shows it as a caption, and you say it aloud as the cursor reaches the step." },
  action: { type: "STRING", description: "click (default) when the user should click it, or hover when they should rest the pointer on it to reveal something. Used by guide_step." },
  screen: { type: "NUMBER", description: "Which display the x and y are on, 1 for the main display (default), 2 for the next. Not needed with find." },
};

/** Shows the user around the screen: the cursor visits each spot, draws on it and labels it while the model narrates. */
export const GUIDE_ON_SCREEN_TOOL = {
  name: "guide_on_screen",
  description:
    "Show the user around their screen. Hook's cursor flies to each step in order, draws a circle, underline, box or arrow on it and shows a short label, about 4 seconds per step. Say one short sentence aloud before calling it. Returns immediately with the steps; then say each step's `say` sentence aloud in order as the cursor reaches it. Use for explaining what parts of an app or screen are. Up to 8 steps.",
  parameters: {
    type: "OBJECT",
    properties: { steps: { type: "ARRAY", description: "Ordered steps to visit.", items: { type: "OBJECT", properties: GUIDE_STEP_PROPERTIES } } },
    required: ["steps"],
  },
};

/** Placement returns immediately; the daemon monitors the action across voice turns. */
export const GUIDE_STEP_TOOL = {
  name: "guide_step",
  description:
    "Point at ONE control the user should click or hover over next. The call confirms placement, not the user's action. Speak this step and end your turn. Hook watches the pointer and sends a fresh screen and the walkthrough goal after the user acts or the marked screen changes. On that follow-up, point at the next visible control or call stop_guide when the requested result is visible. Never combine several clicks into one step.",
  parameters: { type: "OBJECT", properties: {
    ...GUIDE_STEP_PROPERTIES,
    interactive_walkthrough: { type: "BOOLEAN", description: "Set true only when the user explicitly requests live multi-step coaching as they perform the steps. Do not set for lists, how-to questions, or one-off pointing." },
  } },
};

/** Keeps the guide the agent just showed so the user can replay it later by name. */
export const SAVE_GUIDE_TOOL = {
  name: "save_guide",
  description: "Save the guide you just showed (guide_on_screen, or the steps the user just completed with guide_step) under a short title, so the user can ask for it again later. Saved guides find their controls by on-screen text, so they still work after the window moves.",
  parameters: { type: "OBJECT", properties: { title: { type: "STRING", description: "A short title, for example Export a PDF." } }, required: ["title"] },
};

/** Replays a saved guide, or lists the saved guides when no title is given. */
export const PLAY_GUIDE_TOOL = {
  name: "play_guide",
  description: "Replay a saved guide by title on the current screen. With no title, returns the list of saved guide titles so you can ask which one.",
  parameters: { type: "OBJECT", properties: { title: { type: "STRING", description: "Title or a word from it. Omit to list saved guides." } } },
};

/** Clears any guide marks from the screen. */
export const STOP_GUIDE_TOOL = {
  name: "stop_guide",
  description: "Clear the cursor and drawings left on the screen by guide_on_screen or guide_step.",
  parameters: { type: "OBJECT", properties: {} },
};

const DEFAULT_INSTRUCTIONS = "You are Hook, a concise, friendly voice assistant. Keep spoken answers short.";
const FOREGROUND_TASK_TOOL = {
  name: "foreground_task",
  description: "Manage only the current live walkthrough, never background jobs. Use the task_id returned by guide_step. For an interruption, classify its meaning in context: correct (value=new goal); pause for a side question, then resume after answering; replace for a different walkthrough (value=new goal). If ambiguous pause and ask. Complete only when the goal is satisfied: value must quote distinctive fresh visible evidence, or prefix user: followed by the user's explicit confirmation. Cancel and blocked are not success. After resume/correct, use the returned current screen to issue one verified guide_step. run_task starts or steers a separate background job; it does not replace the live walkthrough.",
  parameters: { type: "OBJECT", properties: {
    task_id: { type: "STRING" }, action: { type: "STRING", enum: ["correct", "pause", "resume", "replace", "complete", "cancel", "blocked", "job_status"], description: "Use job_status for a read-only list of recent background job IDs, names and states. This does not start or steer jobs." },
    value: { type: "STRING", description: "New goal for correct/replace, evidence for complete, otherwise a short reason." },
  }, required: ["task_id", "action", "value"] },
};
const GUIDE_DISPLAY_INSTRUCTION = "A release snapshot or look_at_screen attachment shows one foreground window only. Shared video frames show eligible windows on one selected display. A conversation or guide step does not mean sharing was approved or a frame received. Use only visible evidence in the latest applicable frame.";
const isUUID = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
function boundedJPEG(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(256 * 1024 / 3) || !value.startsWith("/9j/")) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.length <= 256 * 1024 && bytes.at(-2) === 255 && bytes.at(-1) === 217 && bytes.toString("base64") === value;
}

function parse(text: string): any | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createGeminiLiveAdapter(io: AdapterIo, settings: LiveSettings): FrameAdapter {
  let setupSent = false;
  let ready = false;
  let heardText = "";
  let inputDone = false;
  let usage: { input_tokens: number; output_tokens: number } = { input_tokens: 0, output_tokens: 0 };
  const pending: string[] = [];
  const toolNames = new Map<string, string>();
  const declaredNames = new Set<string>();
  let imageCall: string | undefined;
  let spokenTurn = false;
  let recording = false;
  let previousSnapshot: { id: string; jpeg: string } | undefined;
  const guideCapable = settings.model === "gemini-3.8-live";
  let mayReserve = false;
  let guideID: string | undefined;
  let conversationDisplay = false;
  let lastGuideFrame = -Infinity;

  const send = (obj: unknown) => io.toUpstream(JSON.stringify(obj));
  const emit = (obj: unknown) => io.toClient(JSON.stringify(obj));

  const sendSetup = (session: any) => {
    setupSent = true;
    const voiceId = String(session?.voice ?? session?.audio?.output?.voice ?? settings.defaultVoice).toLowerCase();
    const voice = GEMINI_VOICES[voiceId] ?? GEMINI_VOICES[settings.defaultVoice] ?? "Puck";
    const instructions = typeof session?.instructions === "string" && session.instructions.trim() ? session.instructions : DEFAULT_INSTRUCTIONS;
    const localReaders = session?.local_screen_readers !== false;
    const foreground = session?.foreground_tasks === true;
    const step = foreground ? {
      ...GUIDE_STEP_TOOL,
      parameters: { ...GUIDE_STEP_TOOL.parameters, properties: { ...GUIDE_STEP_TOOL.parameters.properties,
        expected_result: { type: "STRING", description: "Declare the distinctive visible final result implied by the goal before acting, not an intermediate control. Omit if the outcome requires user confirmation." },
      } },
    } : GUIDE_STEP_TOOL;
    const functionDeclarations = [
      RUN_TASK_TOOL, SCHEDULE_DAILY_TASK_TOOL,
      ...(localReaders ? [LOOK_AT_SCREEN_TOOL, GUIDE_ON_SCREEN_TOOL, step, STOP_GUIDE_TOOL, SAVE_GUIDE_TOOL, PLAY_GUIDE_TOOL]
        : [REQUEST_SHARED_DISPLAY_TOOL, STOP_GUIDE_TOOL]),
      ...(foreground ? [localReaders ? FOREGROUND_TASK_TOOL : {
        ...FOREGROUND_TASK_TOOL,
        description: "Manage an existing foreground task by its known task_id. Never invent a task ID. Use spoken guidance; complete only on fresh visible evidence or explicit user confirmation. Background jobs are separate.",
      }] : []),
    ];
    for (const tool of functionDeclarations) declaredNames.add(tool.name);
    const screenInstructions = !localReaders ? `Use ${REQUEST_SHARED_DISPLAY_TOOL.name} for visual context. ${SHARED_DISPLAY_GUIDANCE}`
      : guideCapable ? GUIDE_DISPLAY_INSTRUCTION : undefined;
    send({
      setup: {
        model: settings.modelPath,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
        systemInstruction: { parts: [{ text: instructions }, ...(screenInstructions ? [{ text: screenInstructions }] : [])] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        // googleSearch is Google's own grounding tool: it runs inside the session, so web questions need no round trip through us.
        tools: [{ functionDeclarations }, { googleSearch: {} }],
      },
    });
  };

  const forward = (obj: any) => {
    switch (obj?.type) {
      case "guide.display.begin":
        if (!isUUID(obj.id)) break;
        if (!guideCapable || (!mayReserve && obj.scope !== "conversation") || guideID) {
          emit({ type: "guide.display.unavailable", id: obj.id });
          break;
        }
        mayReserve = false;
        guideID = obj.id;
        conversationDisplay = obj.scope === "conversation";
        emit({ type: "guide.display.reserved", id: guideID });
        break;
      case "guide.display.end":
        if (guideID && obj.id === guideID) { guideID = undefined; mayReserve = false; conversationDisplay = false; }
        break;
      case "guide.display.frame": {
        const now = performance.now();
        if (!guideID || obj.id !== guideID || now - lastGuideFrame < 1000 || io.canSendGuideFrame?.() === false || !boundedJPEG(obj.jpeg)) break;
        lastGuideFrame = now;
        send({ realtimeInput: { video: { mimeType: "image/jpeg", data: obj.jpeg } } });
        break;
      }
      case "input_audio_buffer.append":
        if (typeof obj.audio === "string") {
          recording = true;
          const rate = Number(obj.rate);
          const mimeType = rate >= 8000 && rate <= 48000 ? `audio/pcm;rate=${Math.round(rate)}` : LIVE_AUDIO_MIME;
          send({ realtimeInput: { audio: { data: obj.audio, mimeType } } });
        }
        break;
      case "input_audio_buffer.commit":
        recording = false;
        send({ realtimeInput: { audioStreamEnd: true } });
        break;
      case "ptt.snapshot": {
        if (!recording || settings.model !== "gemini-3.8-live") break;
        const id = obj.id ?? obj.fallbackId;
        if (id !== undefined && (typeof id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(id))) break;
        let jpeg: string;
        if (typeof obj.ref === "string") {
          if (!previousSnapshot || previousSnapshot.id !== obj.ref) {
            emit({ type: "ptt.snapshot.missing", id });
            break;
          }
          jpeg = previousSnapshot.jpeg;
        } else {
          if (!id || !boundedJPEG(obj.jpeg)) break;
          jpeg = obj.jpeg;
          previousSnapshot = { id, jpeg };
        }
        recording = false;
        send({ realtimeInput: { video: { mimeType: "image/jpeg", data: jpeg } } });
        if (id) emit({ type: "ptt.snapshot.accepted", id });
        break;
      }
      case "conversation.item.create": {
        if (obj.item?.type === "function_call_output") {
          const id = String(obj.item.call_id ?? "");
          const name = toolNames.get(id) ?? RUN_TASK_TOOL.name;
          toolNames.delete(id);
          const jpeg = obj.item.screen_jpeg;
          let parts;
          if (imageCall === id) {
            imageCall = undefined;
            if (boundedJPEG(jpeg)) parts = [{ inlineData: { mimeType: "image/jpeg", data: jpeg } }];
          }
          const visualEvidence = name === LOOK_AT_SCREEN_TOOL.name
            ? (parts ? "foreground_window_image" : "text_only")
            : undefined;
          send({ toolResponse: { functionResponses: [{ id, name, response: { output: String(obj.item.output ?? ""), visualEvidence }, parts }] } });
          break;
        }
        const text = (obj.item?.content ?? []).map((c: any) => c?.text).filter((t: unknown) => typeof t === "string").join(" ");
        if (text) {
          spokenTurn = false;
          imageCall = undefined;
          send({ realtimeInput: { text } });
        }
        break;
      }
      case "session.update":
        emit({ type: "session.updated" });
        break;
      default:
        break; // response.create / response.cancel: Gemini answers turns on its own.
    }
  };

  const flushInput = () => {
    if (heardText && !inputDone) {
      inputDone = true;
      emit({ type: "conversation.item.input_audio_transcription.completed", transcript: heardText });
    }
  };

  return {
    fromClient(text) {
      const obj = parse(text);
      if (!obj) return;
      if (!ready && typeof obj.type === "string" && obj.type.startsWith("guide.display.")) return;
      if (!setupSent) sendSetup(obj.type === "session.update" ? obj.session : null);
      if (!ready) pending.push(text);
      else forward(obj);
    },

    fromUpstream(text) {
      const msg = parse(text);
      if (!msg) return;
      if (msg.setupComplete) {
        ready = true;
        emit({ type: "session.created", ptt_snapshot: guideCapable || undefined, guide_display: guideCapable || undefined, conversation_display: guideCapable || undefined });
        for (const p of pending.splice(0)) forward(parse(p));
        return;
      }
      if (msg.error) {
        if (guideID) emit({ type: "guide.display.unavailable", id: guideID });
        guideID = undefined;
        mayReserve = false;
        emit({ type: "error", error: { message: String(msg.error.message ?? "upstream error") } });
        return;
      }
      if (msg.usageMetadata) {
        usage = { input_tokens: Number(msg.usageMetadata.promptTokenCount) || 0, output_tokens: Number(msg.usageMetadata.responseTokenCount) || 0 };
      }
      const sc = msg.serverContent;
      if (!conversationDisplay && recording && (sc?.interrupted || sc?.inputTranscription?.text?.trim())) {
        mayReserve = false;
        if (guideID) emit({ type: "guide.display.unavailable", id: guideID });
        guideID = undefined;
      }
      if (sc?.interrupted || msg.toolCallCancellation) { spokenTurn = false; imageCall = undefined; }
      if (sc?.inputTranscription?.text?.trim()) spokenTurn = true;
      for (const call of msg.toolCall?.functionCalls ?? []) {
        if (!declaredNames.has(call.name)) {
          send({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { error: "Tool unavailable in this session." } }] } });
          continue;
        }
        if (call.name === GUIDE_STEP_TOOL.name) mayReserve = !guideID && call.args?.interactive_walkthrough === true;
        if (!conversationDisplay && call.name === STOP_GUIDE_TOOL.name) {
          mayReserve = false;
          guideID = undefined;
        }
        toolNames.set(String(call.id), String(call.name));
        imageCall = spokenTurn && settings.model === "gemini-3.8-live" && call.name === LOOK_AT_SCREEN_TOOL.name && typeof call.id === "string" && call.id ? call.id : undefined;
        emit({ type: "response.function_call_arguments.done", call_id: call.id, name: call.name, arguments: JSON.stringify(call.args ?? {}), screen_image: imageCall ? "jpeg" : undefined });
      }
      if (!sc) return;
      if (sc.inputTranscription?.text) {
        if (inputDone) {
          heardText = "";
          inputDone = false;
        }
        heardText += sc.inputTranscription.text;
        emit({ type: "conversation.item.input_audio_transcription.delta", delta: sc.inputTranscription.text });
      }
      if (sc.interrupted) emit({ type: "input_audio_buffer.speech_started" });
      for (const part of sc.modelTurn?.parts ?? []) {
        flushInput();
        if (part?.inlineData?.data) emit({ type: "response.output_audio.delta", delta: part.inlineData.data });
        else if (typeof part?.text === "string") emit({ type: "response.output_text.delta", delta: part.text });
      }
      if (sc.outputTranscription?.text) {
        flushInput();
        emit({ type: "response.output_audio_transcript.delta", delta: sc.outputTranscription.text });
      }
      if (sc.turnComplete) {
        spokenTurn = false;
        flushInput();
        heardText = "";
        inputDone = false;
        emit({ type: "response.done", response: { status: "completed", usage } });
      }
    },
  };
}

/** Builds the upstream connection for Gemini Live: AI Studio with a key, otherwise Vertex with a service-account token. */
export async function connectGeminiLive(): Promise<{ ws: WebSocket; settings: LiveSettings }> {
  const { apiKey } = config.providers.gemini;
  const model = config.realtime.geminiModel;
  const defaultVoice = "puck";
  if (apiKey) {
    const url = process.env.HOOK_GEMINI_LIVE_URL || "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
    return { ws: new WebSocket(url, { headers: { "x-goog-api-key": apiKey } }), settings: { model, defaultVoice, modelPath: `models/${model}` } };
  }
  const v = vertexSettings();
  if (!v || !googleTokens.isConfigured()) throw new Error("realtime provider is not configured");
  const host = v.region === "global" ? "aiplatform.googleapis.com" : `${v.region}-aiplatform.googleapis.com`;
  const headers = await googleTokens.authHeaders();
  const url = `wss://${host}/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`;
  return {
    ws: new WebSocket(url, { headers }),
    settings: { model, defaultVoice, modelPath: `projects/${v.project}/locations/${v.region}/publishers/google/models/${model}` },
  };
}
