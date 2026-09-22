import { traceable, type TraceableConfig } from "langsmith/traceable";

type AnyFunction = (...args: never[]) => unknown;

export function isLangSmithEnabled() {
  const tracing =
    process.env.LANGSMITH_TRACING?.toLowerCase() === "true" ||
    process.env.LANGCHAIN_TRACING_V2?.toLowerCase() === "true";
  const apiKey =
    process.env.LANGSMITH_API_KEY || process.env.LANGCHAIN_API_KEY;

  return Boolean(tracing && apiKey);
}

export function langSmithMetadata(extra?: Record<string, unknown>) {
  return {
    app: "mock-interview-agent",
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "local",
    ...extra,
  };
}

export function traceableIfConfigured<Func extends AnyFunction>(
  fn: Func,
  config: TraceableConfig<Func>,
) {
  const projectName =
    process.env.LANGSMITH_PROJECT ??
    process.env.LANGCHAIN_PROJECT ??
    "mock-interview-agent-local";

  return traceable(fn, {
    project_name: projectName,
    ...config,
    tracingEnabled: isLangSmithEnabled(),
    metadata: {
      ...langSmithMetadata(),
      ...config.metadata,
    },
  });
}

export function textStats(text: string | null | undefined) {
  const normalized = (text ?? "").trim();

  return {
    chars: normalized.length,
    words: normalized ? normalized.split(/\s+/).length : 0,
  };
}
