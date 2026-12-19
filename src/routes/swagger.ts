import { Hono } from "hono";
import type { GatewayEnv } from "../types.js";

export const swaggerRouter = new Hono<GatewayEnv>();

export const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Hook Gateway API",
    version: "1.0.0",
    description: "Hook Cloud & Local LLM Gateway for streaming conversational intelligence, token accounting, and autonomous agent orchestration.",
  },
  servers: [
    { url: "http://127.0.0.1:8080", description: "Local Gateway Server" },
    { url: "http://localhost:8080", description: "Localhost" },
  ],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "User JWT access token from /auth/login or /auth/signup",
      },
    },
  },
  security: [{ BearerAuth: [] }],
  paths: {
    "/agent/turn-lease/{id}/detail": {
      get: {
        summary: "Read a background job timeline (own user session only)",
        tags: ["Agent"],
        parameters: [{name:"id", in:"path", required:true, schema:{type:"string", format:"uuid"}}],
        responses: {200:{description:"Bounded, timestamped diagnostic events; missing stages are unknown"},
          401:{description:"Sign in required"},403:{description:"User session required"},404:{description:"Trace unavailable"}},
      },
    },
    "/health": {
      get: {
        summary: "Service healthcheck",
        tags: ["System"],
        security: [],
        responses: {
          200: {
            description: "Gateway service is healthy",
            content: { "application/json": { schema: { type: "object", properties: { status: { type: "string" }, service: { type: "string" }, uptime: { type: "number" } } } } },
          },
        },
      },
    },
    "/app/config": {
      get: {
        summary: "Get application runtime configuration & feature flags",
        tags: ["System"],
        security: [],
        responses: { 200: { description: "App configuration object" } },
      },
    },
    "/updates/manifest": {
      get: {
        summary: "Get combined macOS and Windows auto-update release metadata",
        tags: ["System"],
        security: [],
        responses: { 200: { description: "Update manifest for macOS and Windows" } },
      },
    },
    "/updates/macos/appcast.xml": {
      get: {
        summary: "Get Sparkle 2 XML appcast feed for macOS auto-updates",
        tags: ["System"],
        security: [],
        responses: { 200: { description: "Sparkle 2 RSS/XML appcast" } },
      },
    },
    "/updates/windows/manifest.json": {
      get: {
        summary: "Get Windows auto-update release manifest",
        tags: ["System"],
        security: [],
        responses: { 200: { description: "Windows update feed JSON" } },
      },
    },
    "/updates/download/{platform}": {
      get: {
        summary: "Download or redirect to the latest macOS (.dmg) or Windows (.exe) installer",
        tags: ["System"],
        security: [],
        parameters: [
          {
            name: "platform",
            in: "path",
            required: true,
            schema: { type: "string", enum: ["macos", "mac", "windows", "win"] },
          },
        ],
        responses: {
          200: { description: "Direct installer binary stream" },
          302: { description: "Redirect to hosted installer download URL" },
          404: { description: "No installer available yet for the requested platform" },
        },
      },
    },
    "/updates/notify": {
      post: {
        summary: "Subscribe an email address to macOS or Windows installer release notifications",
        tags: ["System"],
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email"],
                properties: {
                  email: { type: "string", format: "email" },
                  platform: { type: "string", enum: ["macos", "mac", "windows", "win", "all"] },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Subscribed to release notifications" },
          400: { description: "Invalid email or platform" },
        },
      },
    },
    "/auth/signup": {
      post: {
        summary: "Register new user account & device",
        tags: ["Auth"],
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "password", "device_id"],
                properties: {
                  email: { type: "string", format: "email" },
                  password: { type: "string", minLength: 8 },
                  full_name: { type: "string" },
                  device_id: { type: "string" },
                  device_name: { type: "string" },
                  platform: { type: "string" },
                },
              },
            },
          },
        },
        responses: { 201: { description: "Session created" }, 400: { description: "Validation error" } },
      },
    },
    "/auth/login": {
      post: {
        summary: "Authenticate with email and password",
        tags: ["Auth"],
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "password", "device_id"],
                properties: {
                  email: { type: "string" },
                  password: { type: "string" },
                  device_id: { type: "string" },
                  device_name: { type: "string" },
                  platform: { type: "string" },
                },
              },
            },
          },
        },
        responses: { 200: { description: "Login successful with tokens" } },
      },
    },
    "/auth/refresh": {
      post: {
        summary: "Rotate refresh token and mint fresh access token",
        tags: ["Auth"],
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["refresh_token", "device_id"],
                properties: {
                  refresh_token: { type: "string" },
                  device_id: { type: "string" },
                },
              },
            },
          },
        },
        responses: { 200: { description: "Tokens rotated" } },
      },
    },
    "/auth/logout": {
      post: {
        summary: "Revoke device session",
        tags: ["Auth"],
        responses: { 200: { description: "Logged out" } },
      },
    },
    "/runtime/model-policy": {
      get: {
        summary: "Get available models and reasoning options for active tier",
        tags: ["Policy"],
        responses: { 200: { description: "Model policy catalog" } },
      },
    },
    "/runtime/tool-policy": {
      get: {
        summary: "Get tool access policies for desktop and cloud sandboxes",
        tags: ["Policy"],
        responses: { 200: { description: "Tool policy dictionary" } },
      },
    },
    "/brain/turn": {
      post: {
        summary: "Multimodal SSE streaming conversation turn",
        description: "Streams model tokens, tool call deltas, and usage over Server-Sent Events (SSE). Powered by Vertex AI Gemini.",
        tags: ["Brain"],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["prompt"],
                properties: {
                  prompt: { type: "string", description: "User instruction or question" },
                  model: { type: "string", default: "google/gemini-3.5-flash-lite" },
                  history: { type: "array", items: { type: "object" } },
                  tools: { type: "array", items: { type: "object" } },
                  screenshot_base64: { type: "string" },
                },
              },
            },
          },
        },
        responses: { 200: { description: "SSE stream (text/event-stream)" } },
      },
    },
    "/brain/v2/turn": {
      post: {
        summary: "Conversational turn backed by OpenRouter DeepSeek",
        tags: ["Brain"],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
        responses: { 200: { description: "SSE stream" } },
      },
    },
    "/brain/ears/token": {
      post: {
        summary: "Reserve single-use dictation token",
        tags: ["Dictation"],
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { language: { type: "string" } } } } } },
        responses: { 200: { description: "Ephemeral ears token" } },
      },
    },
    "/brain/ears/transcribe": {
      post: {
        summary: "Transcribe audio WAV file to text",
        tags: ["Dictation"],
        requestBody: { content: { "audio/wav": { schema: { type: "string", format: "binary" } } } },
        responses: { 200: { description: "Transcription result" } },
      },
    },
    "/agent/turn-lease": {
      post: {
        summary: "Create autonomous agent turn lease",
        tags: ["Agent"],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["supports_agent_turn_lease", "turn_id", "task_id", "idempotency_key"],
                properties: {
                  supports_agent_turn_lease: { type: "boolean", default: true },
                  turn_id: { type: "string" },
                  task_id: { type: "string" },
                  idempotency_key: { type: "string" },
                },
              },
            },
          },
        },
        responses: { 200: { description: "Turn lease record" } },
      },
    },
    "/agent/turn-lease/{id}/status": {
      get: {
        summary: "Check agent turn lease status",
        tags: ["Agent"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Lease status" } },
      },
    },
    "/agent/turn-lease/{id}/complete": {
      post: {
        summary: "Complete agent lease and record final usage",
        tags: ["Agent"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { status: { type: "string", enum: ["completed", "failed", "cancelled"] } } } } } },
        responses: { 200: { description: "Completed lease" } },
      },
    },
    "/agent/realtime/voices": {
      get: {
        summary: "List available realtime speech voices",
        tags: ["Realtime Voice"],
        responses: { 200: { description: "Voices array" } },
      },
    },
    "/agent/realtime/session": {
      post: {
        summary: "Create ephemeral realtime session",
        tags: ["Realtime Voice"],
        responses: { 200: { description: "Session token" } },
      },
    },
    "/codex-thread-launch": {
      post: {
        summary: "Initialize or title a Codex thread",
        tags: ["Threads"],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["user_prompt", "is_fresh_thread", "launch_source"],
                properties: {
                  user_prompt: { type: "string" },
                  is_fresh_thread: { type: "boolean" },
                  launch_source: { type: "string", enum: ["text", "voice"] },
                },
              },
            },
          },
        },
        responses: { 200: { description: "Thread title & cues" } },
      },
    },
    "/agent-messages": {
      get: {
        summary: "Get paginated agent messages",
        tags: ["Threads"],
        parameters: [{ name: "thread_id", in: "query", schema: { type: "string" } }],
        responses: { 200: { description: "Message list" } },
      },
    },
    "/me": {
      get: {
        summary: "Get current user profile",
        tags: ["User"],
        responses: { 200: { description: "Profile data" } },
      },
    },
    "/me/devices": {
      get: {
        summary: "List registered devices",
        tags: ["User"],
        responses: { 200: { description: "Devices array" } },
      },
    },
    "/me/plan": {
      get: {
        summary: "Get plan details and quota consumption meters",
        tags: ["User"],
        responses: { 200: { description: "Plan snapshot" } },
      },
    },
    "/me/memory": {
      get: {
        summary: "Get persistent user memory profile",
        tags: ["Memory"],
        responses: { 200: { description: "Memory document" } },
      },
    },
    "/me/memory/save": {
      post: {
        summary: "Save updated user memory profile",
        tags: ["Memory"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["markdown"], properties: { markdown: { type: "string" } } } } },
        },
        responses: { 200: { description: "Saved version" } },
      },
    },
    "/me/calendar/upcoming": {
      get: {
        summary: "Get upcoming calendar events",
        tags: ["Calendar"],
        responses: { 200: { description: "Calendar events" } },
      },
    },
    "/skills/library": {
      get: {
        summary: "List built-in skill catalog",
        tags: ["Skills"],
        responses: { 200: { description: "Skills library" } },
      },
    },
    "/skills/creations": {
      get: {
        summary: "List custom user skills",
        tags: ["Skills"],
        responses: { 200: { description: "User creations" } },
      },
    },
    "/skills/create": {
      post: {
        summary: "Create or update custom user skill",
        tags: ["Skills"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["manifest"], properties: { manifest: { type: "object" }, save: { type: "boolean" } } } } },
        },
        responses: { 201: { description: "Created skill" } },
      },
    },
    "/proactive-agents": {
      get: {
        summary: "List proactive task suggestions",
        tags: ["Proactive"],
        responses: { 200: { description: "Suggestions list" } },
      },
    },
    "/agent/notifications": {
      get: {
        summary: "Get notification center items",
        tags: ["Notifications"],
        responses: { 200: { description: "Notifications list" } },
      },
      post: {
        summary: "Send desktop notification",
        tags: ["Notifications"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["title"], properties: { title: { type: "string" }, body: { type: "string" } } } } },
        },
        responses: { 201: { description: "Created notification" } },
      },
    },
    "/browser/status": {
      get: {
        summary: "Get browser automation provider status",
        tags: ["Browser"],
        responses: { 200: { description: "Supported browsers" } },
      },
    },
    "/connectors": {
      get: {
        summary: "List configured SaaS connectors",
        tags: ["Connectors"],
        responses: { 200: { description: "Active integrations" } },
      },
    },
    "/connectors/tools": {
      get: {
        summary: "List executable connector tools",
        tags: ["Connectors"],
        responses: { 200: { description: "Tools list" } },
      },
    },
    "/billing/paywall": {
      get: {
        summary: "Get paywall details for a quota surface",
        tags: ["Billing"],
        parameters: [{ name: "surface", in: "query", required: true, schema: { type: "string", enum: ["messages", "agents", "dictation", "realtime"] } }],
        responses: { 200: { description: "Paywall options" } },
      },
    },
  },
};

const swaggerHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Hook Gateway API - Swagger Documentation</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
  <style>
    body { margin: 0; background: #fafafa; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    .topbar { background-color: #1e1e2e; padding: 12px 24px; color: #cdd6f4; display: flex; align-items: center; justify-content: space-between; border-bottom: 2px solid #89b4fa; }
    .topbar h1 { margin: 0; font-size: 1.25rem; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .topbar .badge { background: #89b4fa; color: #11111b; font-size: 0.75rem; padding: 2px 8px; border-radius: 9999px; font-weight: 700; }
    .topbar .links { display: flex; gap: 16px; font-size: 0.875rem; }
    .topbar a { color: #89b4fa; text-decoration: none; }
    .topbar a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="topbar">
    <h1>🪝 Hook Gateway API <span class="badge">v1.0.0</span></h1>
    <div class="links">
      <a href="/openapi.json" target="_blank">Raw OpenAPI JSON</a>
      <a href="/health" target="_blank">Health</a>
    </div>
  </div>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js" crossorigin></script>
  <script>
    window.onload = () => {
      window.ui = SwaggerUIBundle({
        url: '/openapi.json',
        dom_id: '#swagger-ui',
        deepLinking: true,
        presets: [
          SwaggerUIBundle.presets.apis,
          SwaggerUIBundle.SwaggerUIStandalonePreset
        ],
        layout: "BaseLayout",
        persistAuthorization: true,
      });
    };
  </script>
</body>
</html>`;

swaggerRouter.get("/openapi.json", (c) => c.json(openApiSpec));
swaggerRouter.get("/swagger", (c) => c.html(swaggerHtml));
swaggerRouter.get("/swagger/", (c) => c.html(swaggerHtml));
swaggerRouter.get("/docs", (c) => c.redirect("/swagger"));
