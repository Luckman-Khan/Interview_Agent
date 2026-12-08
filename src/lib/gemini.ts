import {
  GoogleGenerativeAI,
  SchemaType,
  type ResponseSchema,
} from "@google/generative-ai";

type GeminiModel = ReturnType<GoogleGenerativeAI["getGenerativeModel"]>;

const geminiClients = new Map<string, GoogleGenerativeAI>();

function getGeminiApiKeys() {
  const keys = [
    process.env.GEMINI_API_KEY_PRIMARY || process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_FALLBACK,
  ].filter((key): key is string => Boolean(key));

  if (keys.length === 0) {
    throw new Error(
      "GEMINI_API_KEY_PRIMARY or GEMINI_API_KEY must be configured.",
    );
  }

  return [...new Set(keys)];
}

export function getGeminiClient(apiKey = getGeminiApiKeys()[0]) {
  const existingClient = geminiClients.get(apiKey);

  if (existingClient) {
    return existingClient;
  }

  const client = new GoogleGenerativeAI(apiKey);
  geminiClients.set(apiKey, client);

  return client;
}

export function getGeminiModel(systemInstruction?: string, modelName?: string) {
  return getGeminiClient().getGenerativeModel({
    model: modelName || getGeminiModelName(),
    systemInstruction,
  });
}

export function getGeminiModelName() {
  return process.env.GEMINI_MODEL || "gemini-3.8-flash";
}

function getGeminiModelCandidates() {
  const primary = getGeminiModelName();
  const fallback = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite";

  return [...new Set([primary, fallback])];
}

function isRetryableGeminiError(error: unknown) {
  const candidate = error as { status?: number; message?: string } | null;
  const status = candidate?.status;
  const message = candidate?.message?.toLowerCase() ?? String(error).toLowerCase();

  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    message.includes("high demand") ||
    message.includes("service unavailable") ||
    message.includes("temporarily unavailable") ||
    message.includes("overloaded") ||
    message.includes("unavailable") ||
    message.includes("model not found") ||
    message.includes("model does not exist") ||
    message.includes("model is not supported") ||
    message.includes("api key not valid") ||
    message.includes("invalid api key") ||
    message.includes("unauthorized") ||
    message.includes("permission denied")
  );
}

function getRetryDelayMs(attempt: number) {
  const configured = Number(process.env.GEMINI_RETRY_BASE_DELAY_MS);
  const baseDelay = Number.isFinite(configured) ? Math.max(configured, 100) : 500;

  return baseDelay * 2 ** attempt + Math.floor(Math.random() * 250);
}

export async function withGeminiFallback<T>(
  systemInstruction: string | undefined,
  operation: (model: GeminiModel, modelName: string) => Promise<T>,
) {
  const configuredAttempts = Number(process.env.GEMINI_RETRY_ATTEMPTS);
  const retriesPerModel = Number.isFinite(configuredAttempts)
    ? Math.min(Math.max(Math.floor(configuredAttempts), 0), 3)
    : 1;
  let lastError: unknown;

  for (const modelName of getGeminiModelCandidates()) {
    for (const apiKey of getGeminiApiKeys()) {
      for (let attempt = 0; attempt <= retriesPerModel; attempt += 1) {
        try {
          const model = getGeminiClient(apiKey).getGenerativeModel({
            model: modelName,
            systemInstruction,
          });
          const result = await operation(model, modelName);

          return { result, modelName };
        } catch (error) {
          lastError = error;

          if (!isRetryableGeminiError(error)) {
            throw error;
          }

          const hasRetryRemaining = attempt < retriesPerModel;
          if (hasRetryRemaining) {
            await new Promise((resolve) =>
              setTimeout(resolve, getRetryDelayMs(attempt)),
            );
          }
        }
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Gemini generation failed after retries and fallback models.");
}

export const interviewBlueprintSchema: ResponseSchema = {
  type: SchemaType.OBJECT,
  required: [
    "role_summary",
    "topics_to_cover",
    "skill_gaps",
    "red_flags",
    "opening_question",
    "difficulty_progression",
    "total_questions_target",
  ],
  properties: {
    role_summary: { type: SchemaType.STRING },
    topics_to_cover: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    skill_gaps: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    red_flags: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    opening_question: { type: SchemaType.STRING },
    difficulty_progression: { type: SchemaType.STRING },
    total_questions_target: { type: SchemaType.INTEGER },
  },
};

export const interviewReportSchema: ResponseSchema = {
  type: SchemaType.OBJECT,
  required: [
    "overall_score",
    "strengths",
    "weaknesses",
    "topics_covered",
    "topics_missed",
    "recommended_focus",
  ],
  properties: {
    overall_score: { type: SchemaType.NUMBER },
    strengths: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    weaknesses: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    topics_covered: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    topics_missed: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
    },
    recommended_focus: { type: SchemaType.STRING },
  },
};
