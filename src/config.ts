/**
 * Hook Gateway Configuration
 * Reads from environment variables with safe development defaults.
 */

export const DEV_JWT_SECRET = "hook_jwt_secret_development_key_32bytes";
export const DEV_DB_PASSWORD = "hook_secret_password_change_in_prod";

/** True when Postgres persistence should be used instead of in-memory stores. */
export function isPostgresConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "production" || Boolean(env.HOOK_DB_HOST || env.DATABASE_URL);
}

/** Throws when NODE_ENV=production and secrets are missing or still the development defaults. */
export function assertProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== "production") return;
  const problems: string[] = [];
  const secret = env.HOOK_JWT_SECRET;
  if (!secret || secret === DEV_JWT_SECRET || secret.length < 32) {
    problems.push("HOOK_JWT_SECRET must be a unique value of at least 32 characters");
  }
  if (env.HOOK_TEST_MODE === "1") {
    problems.push("HOOK_TEST_MODE must not be enabled in production");
  }
  if (!env.HOOK_PUBLIC_URL?.startsWith("https://")) {
    problems.push("HOOK_PUBLIC_URL must be the public https:// base URL (used for the Google redirect)");
  }
  const hasDatabaseUrl = Boolean(env.DATABASE_URL?.trim());
  const password = env.HOOK_DB_PASSWORD;
  if (!hasDatabaseUrl && (!password || password === DEV_DB_PASSWORD)) {
    problems.push("DATABASE_URL or a non-default HOOK_DB_PASSWORD must be set");
  }
  if (env.HOOK_MOCK_UPSTREAM === "true") {
    problems.push("HOOK_MOCK_UPSTREAM must not be enabled in production");
  }
  const vertexReady = Boolean(env.VERTEX_PROJECT);
  const keyVar: Record<string, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", openrouter: "OPENROUTER_API_KEY", github: "GITHUB_MODELS_TOKEN", gemini: "GEMINI_API_KEY" };
  const order = (env.HOOK_PROVIDER_ORDER || (env.GEMINI_API_KEY ? "gemini" : "anthropic,openai")).split(",").map((n) => n.trim()).filter(Boolean);
  if (!order.some((name) => (keyVar[name] && env[keyVar[name]]) || (name === "gemini" && vertexReady))) {
    problems.push("at least one provider in HOOK_PROVIDER_ORDER must have its credential set");
  }
  if (problems.length > 0) {
    throw new Error(`Refusing to start in production: ${problems.join("; ")}`);
  }
}

export const config = {
  port: Number.parseInt(process.env.HOOK_GATEWAY_PORT || process.env.PORT || "8080", 10),
  host: process.env.HOOK_GATEWAY_HOST || "0.0.0.0",

  db: {
    connectionString: process.env.DATABASE_URL || "",
    host: process.env.HOOK_DB_HOST || "127.0.0.1",
    port: Number.parseInt(process.env.HOOK_DB_PORT || "5433", 10), // Docker default mapped to 5433
    user: process.env.HOOK_DB_USER || "hook_admin",
    password: process.env.HOOK_DB_PASSWORD || DEV_DB_PASSWORD,
    database: process.env.HOOK_DB_NAME || "hook_db",
  },

  stripe: {
    secretKey: process.env.HOOK_STRIPE_SECRET_KEY || "",
    webhookSecret: process.env.HOOK_STRIPE_WEBHOOK_SECRET || "",
    prices: {
      pro_month: process.env.HOOK_STRIPE_PRICE_PRO_MONTH || "",
      pro_year: process.env.HOOK_STRIPE_PRICE_PRO_YEAR || "",
      max_month: process.env.HOOK_STRIPE_PRICE_MAX_MONTH || "",
      max_year: process.env.HOOK_STRIPE_PRICE_MAX_YEAR || "",
    } as Record<string, string>,
    successUrl: process.env.HOOK_STRIPE_SUCCESS_URL || "hook://billing/success",
    cancelUrl: process.env.HOOK_STRIPE_CANCEL_URL || "hook://billing/cancel",
  },

  auth: {
    jwtSecret: process.env.HOOK_JWT_SECRET || DEV_JWT_SECRET,
    tokenTtlSeconds: 900, // 15 minutes HeyClicky harness token parity
    publicUrl: process.env.HOOK_PUBLIC_URL || `http://localhost:${process.env.HOOK_GATEWAY_PORT || process.env.PORT || "8080"}`,
    appRedirect: process.env.HOOK_APP_REDIRECT || "hook://auth",
    google: {
      clientId: process.env.HOOK_GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.HOOK_GOOGLE_CLIENT_SECRET || "",
    },
  },

  /** Realtime voice relay. The gateway fixes the upstream URL and model; clients cannot choose them. */
  realtime: {
    path: "/agent/realtime/ws",
    upstreamUrl: process.env.HOOK_REALTIME_URL || "wss://api.openai.com/v1/realtime",
    model: process.env.HOOK_REALTIME_MODEL || "gpt-realtime-2.1",
    provider: (process.env.HOOK_REALTIME_PROVIDER || (process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY ? "gemini" : "auto")).toLowerCase(),
    geminiModel: process.env.HOOK_REALTIME_GEMINI_MODEL || "gemini-3.8-live",
    maxSessionSeconds: Number(process.env.HOOK_REALTIME_MAX_SECONDS) || 1800,
    maxMessageBytes: 1024 * 1024,
  },

  providers: {
    anthropic: {
      apiKey: process.env.ANTHROPIC_API_KEY || "",
      baseUrl: process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com/v1",
      defaultModel: process.env.ANTHROPIC_DEFAULT_MODEL || "claude-sonnet-5-5",
    },
    openai: {
      apiKey: process.env.OPENAI_API_KEY || "",
      baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      defaultModel: "gpt-4o",
    },
    // GitHub Models: an OpenAI-compatible API authenticated with a GitHub token that has the `models` permission.
    // Rate-limited and meant for prototyping; use a production provider before launch.
    github: {
      apiKey: process.env.GITHUB_MODELS_TOKEN || "",
      baseUrl: process.env.GITHUB_MODELS_BASE_URL || "https://models.github.ai/inference",
      defaultModel: process.env.GITHUB_MODELS_DEFAULT_MODEL || "openai/gpt-4.1",
    },
    // A static GEMINI_API_KEY always targets AI Studio (a key is not valid on Vertex); Vertex needs VERTEX_PROJECT with no key.
    // Google AI Studio Gemini through its OpenAI-compatible endpoint. Free-tier keys are rate-limited; for prototyping.
    gemini: {
      apiKey: process.env.GEMINI_API_KEY || "",
      baseUrl: process.env.GEMINI_BASE_URL || (process.env.VERTEX_PROJECT && !process.env.GEMINI_API_KEY
        ? `https://${(process.env.VERTEX_REGION || "us-central1") === "global" ? "aiplatform.googleapis.com" : `${process.env.VERTEX_REGION || "us-central1"}-aiplatform.googleapis.com`}/v1/projects/${process.env.VERTEX_PROJECT}/locations/${process.env.VERTEX_REGION || "us-central1"}/endpoints/openapi`
        : "https://generativelanguage.googleapis.com/v1beta/openai"),
      defaultModel: process.env.GEMINI_DEFAULT_MODEL || (process.env.VERTEX_PROJECT && !process.env.GEMINI_API_KEY ? "google/gemini-3.5-flash-lite" : "gemini-3.5-flash-lite"),
    },
    openrouter: {
      apiKey: process.env.OPENROUTER_API_KEY || "",
      baseUrl: process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
      defaultModel: "anthropic/claude-3.5-sonnet",
    },
  },

  /** Comma-separated provider names tried in order. Unconfigured providers are skipped. */
  providerOrder: (process.env.HOOK_PROVIDER_ORDER || (process.env.GEMINI_API_KEY || process.env.VERTEX_PROJECT ? "gemini" : "anthropic,openai"))
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean),

  mockUpstream: process.env.HOOK_MOCK_UPSTREAM === "true" || process.env.NODE_ENV === "test",
};

