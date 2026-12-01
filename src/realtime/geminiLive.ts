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

/** Lets a voice conversation hand real work (files, web, apps) to the background agent. */
export const RUN_TASK_TOOL = {
  name: "run_task",
  description: "Start a background agent for a task that needs the user's computer, files or apps, or long multi-step research. Returns immediately; the result is announced later.",
  parameters: { type: "OBJECT", properties: { task: { type: "STRING", description: "What the agent should do, in the user's words." } }, required: ["task"] },
};

/** Lets the voice model look at the user's screen on demand; the client answers with a text description of the window. */
export const LOOK_AT_SCREEN_TOOL = {
  name: "look_at_screen",
  description:
    "Look at the user's screen right now. Returns the front app's window title and controls, plus all the text visible on the whole screen grouped by window from front to back, read on the user's Mac. Use it when the user says \"this\", \"here\" or \"that\", asks what is on their screen, or wants help with what they are looking at.",
  parameters: {
    type: "OBJECT",
    properties: {
      app: { type: "STRING", description: "Optional app name to outline instead of the front app, for example Safari." },
      include_text: { type: "BOOLEAN", description: "Read the text on the whole screen too. Defaults to true; set false for a quicker look at just the window's controls." },
    },
  },
};

const DEFAULT_INSTRUCTIONS = "You are Hook, a concise, friendly voice assistant. Keep spoken answers short.";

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

  const send = (obj: unknown) => io.toUpstream(JSON.stringify(obj));
  const emit = (obj: unknown) => io.toClient(JSON.stringify(obj));

  const sendSetup = (session: any) => {
    setupSent = true;
    const voiceId = String(session?.voice ?? session?.audio?.output?.voice ?? settings.defaultVoice).toLowerCase();
    const voice = GEMINI_VOICES[voiceId] ?? GEMINI_VOICES[settings.defaultVoice] ?? "Puck";
    const instructions = typeof session?.instructions === "string" && session.instructions.trim() ? session.instructions : DEFAULT_INSTRUCTIONS;
    send({
      setup: {
        model: settings.modelPath,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
        systemInstruction: { parts: [{ text: instructions }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        // googleSearch is Google's own grounding tool: it runs inside the session, so web questions need no round trip through us.
        tools: [{ functionDeclarations: [RUN_TASK_TOOL, LOOK_AT_SCREEN_TOOL] }, { googleSearch: {} }],
      },
    });
  };

  const forward = (obj: any) => {
    switch (obj?.type) {
      case "input_audio_buffer.append":
        if (typeof obj.audio === "string") {
          const rate = Number(obj.rate);
          const mimeType = rate >= 8000 && rate <= 48000 ? `audio/pcm;rate=${Math.round(rate)}` : LIVE_AUDIO_MIME;
          send({ realtimeInput: { audio: { data: obj.audio, mimeType } } });
        }
        break;
      case "input_audio_buffer.commit":
        send({ realtimeInput: { audioStreamEnd: true } });
        break;
      case "conversation.item.create": {
        if (obj.item?.type === "function_call_output") {
          const id = String(obj.item.call_id ?? "");
          send({ toolResponse: { functionResponses: [{ id, name: toolNames.get(id) ?? RUN_TASK_TOOL.name, response: { output: String(obj.item.output ?? "") } }] } });
          break;
        }
        const text = (obj.item?.content ?? []).map((c: any) => c?.text).filter((t: unknown) => typeof t === "string").join(" ");
        if (text) send({ realtimeInput: { text } });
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
      if (!setupSent) sendSetup(obj.type === "session.update" ? obj.session : null);
      if (!ready) pending.push(text);
      else forward(obj);
    },

    fromUpstream(text) {
      const msg = parse(text);
      if (!msg) return;
      if (msg.setupComplete) {
        ready = true;
        emit({ type: "session.created" });
        for (const p of pending.splice(0)) forward(parse(p));
        return;
      }
      if (msg.error) {
        emit({ type: "error", error: { message: String(msg.error.message ?? "upstream error") } });
        return;
      }
      if (msg.usageMetadata) {
        usage = { input_tokens: Number(msg.usageMetadata.promptTokenCount) || 0, output_tokens: Number(msg.usageMetadata.responseTokenCount) || 0 };
      }
      for (const call of msg.toolCall?.functionCalls ?? []) {
        toolNames.set(String(call.id), String(call.name));
        emit({ type: "response.function_call_arguments.done", call_id: call.id, name: call.name, arguments: JSON.stringify(call.args ?? {}) });
      }
      const sc = msg.serverContent;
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
