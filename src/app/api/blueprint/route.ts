import { NextResponse } from "next/server";

import { logDetailedError, safeUrlHost } from "@/lib/debug";
import { interviewBlueprintSchema, withGeminiFallback } from "@/lib/gemini";
import { langSmithMetadata, textStats, traceableIfConfigured } from "@/lib/langsmith";
import { ensureRedisConnection } from "@/lib/redis";
import { getSupabaseServerClient } from "@/lib/supabase";
import type { InterviewBlueprint, RedisInterviewState } from "@/types";

export const maxDuration = 60;

function compactContext(text: string | null | undefined, maxChars: number) {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();

  if (normalized.length <= maxChars) {
    return normalized;
  }

  return `${normalized.slice(0, maxChars)}...`;
}

function extractJsonPayload(text: string) {
  const trimmed = text.trim();
  const withoutCodeFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  if (withoutCodeFence.startsWith("{") && withoutCodeFence.endsWith("}")) {
    return withoutCodeFence;
  }

  const match = withoutCodeFence.match(/\{[\s\S]*\}/);

  if (!match) {
    throw new Error(
      `Gemini did not return valid JSON. Raw response preview: ${withoutCodeFence.slice(0, 300)}`,
    );
  }

  return match[0];
}

function normalizeOpeningQuestion(blueprint: InterviewBlueprint) {
  const question = blueprint.opening_question?.trim();

  // If question is missing, too long (> 180 chars), contains multiple sentences/questions,
  // or attempts to cram multiple topics into the opener, fall back to a clean, single-focused welcome
  if (
    !question ||
    question.length > 180 ||
    question.split("?").length > 2 ||
    question.toLowerCase().includes("particularly your experience with") ||
    question.toLowerCase().includes("tell me about your project")
  ) {
    return "Welcome! Thanks for taking the time to speak with me today. To get us started, could you briefly introduce yourself and give a high-level overview of your background?";
  }

  return question;
}

async function generateBlueprint(
  cvText: string,
  jdText: string,
  conciseMode = false,
) {
  const systemInstruction =
    "You are an expert technical interviewer preparing a structured job interview blueprint. Return valid JSON only.";

  const prompt = conciseMode
    ? `Candidate CV Summary:
${cvText}

Job Description Summary:
${jdText}

Return one compact JSON object with exactly these rules:
- role_summary: 1 sentence summarizing the core objective of the role
- topics_to_cover: exactly 5 topics arranged in a natural conversational arc (1: foundational experience & core stack, 2: architecture & technical implementation, 3: complex problem-solving & trade-offs, 4: edge cases, bottlenecks or scaling, 5: situational decision-making & leadership/team dynamics)
- skill_gaps: up to 3 short strings
- red_flags: up to 2 short strings
- opening_question: exactly ONE simple, warm, welcoming question inviting the candidate to introduce themselves and give a brief overview of their background. Do NOT list multiple technologies, libraries, or architectures in this opening question.
- difficulty_progression: exactly "easy -> medium -> hard -> scenario"
- total_questions_target: exactly 8

Do not add any extra keys. Keep every value concise.`
    : `Candidate CV:
${cvText}

Job Description:
${jdText}

Generate a compact interview blueprint as JSON with exactly these fields:
{
  "role_summary": "one concise sentence summarizing the core objective of the role",
  "topics_to_cover": [
    "5 topics arranged in natural conversational arc: 1. Foundational experience & core stack, 2. Technical implementation & architecture, 3. Critical problem solving & trade-offs, 4. Edge cases & scaling bottlenecks, 5. Situational decisions & team collaboration"
  ],
  "skill_gaps": ["up to 3 concise skill gaps to gently probe"],
  "red_flags": ["up to 2 subtle watch points to verify"],
  "opening_question": "exactly ONE simple, warm opening question asking the candidate to introduce themselves and share a high-level overview of their background. Must not mention specific technologies or projects.",
  "difficulty_progression": "easy -> medium -> hard -> scenario",
  "total_questions_target": 8
}

Keep the JSON concise and do not include markdown.
The opening_question must be simple, conversational, and single-topic.`;

  const { result: streamResult } = await withGeminiFallback(
    systemInstruction,
    (model) =>
      model.generateContentStream({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens: conciseMode ? 1024 : 2048,
          temperature: 0.2,
          responseMimeType: "application/json",
          responseSchema: interviewBlueprintSchema,
          // @ts-expect-error -- thinkingConfig is supported by Gemini but not yet in SDK types
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
  );

  let fullText = "";
  for await (const chunk of streamResult.stream) {
    fullText += chunk.text();
  }

  const blueprint = JSON.parse(extractJsonPayload(fullText)) as InterviewBlueprint;

  return {
    ...blueprint,
    opening_question: normalizeOpeningQuestion(blueprint),
  };
}

const generateBlueprintWithTrace = traceableIfConfigured(generateBlueprint, {
  name: "generate_interview_blueprint",
  run_type: "llm",
  tags: ["gemini", "blueprint"],
  metadata: langSmithMetadata({
    route: "/api/blueprint",
    provider: "google",
    model: process.env.GEMINI_MODEL || "gemini-3.8-flash",
  }),
  processInputs: (inputs) => {
    const [cvText, jdText, conciseMode] = inputs.args;

    return {
      cv_text: textStats(cvText),
      jd_text: textStats(jdText),
      concise_mode: Boolean(conciseMode),
      redaction: "Raw CV and job description text are not stored in LangSmith.",
    };
  },
  processOutputs: (blueprint) => ({
    role_summary: blueprint.role_summary,
    topics_to_cover_count: blueprint.topics_to_cover?.length ?? 0,
    skill_gaps_count: blueprint.skill_gaps?.length ?? 0,
    red_flags_count: blueprint.red_flags?.length ?? 0,
    total_questions_target: blueprint.total_questions_target,
  }),
});

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { sessionId?: string };
    const sessionId = body.sessionId?.trim();

    if (!sessionId) {
      return NextResponse.json({ error: "sessionId is required." }, { status: 400 });
    }

    const supabase = getSupabaseServerClient();
    const sessionResponse = await supabase
      .from("interview_sessions")
      .select("id, cv_parsed_text, jd_text")
      .eq("id", sessionId)
      .single();

    const session = sessionResponse.data as {
      id: string;
      cv_parsed_text: string | null;
      jd_text: string | null;
    } | null;

    if (sessionResponse.error || !session) {
      return NextResponse.json({ error: "Interview session not found." }, { status: 404 });
    }

    const primaryCvText = compactContext(session.cv_parsed_text, 6000);
    const primaryJdText = compactContext(session.jd_text, 4500);
    const fallbackCvText = compactContext(session.cv_parsed_text, 2500);
    const fallbackJdText = compactContext(session.jd_text, 2000);

    let blueprint: InterviewBlueprint;

    try {
      blueprint = await generateBlueprintWithTrace(primaryCvText, primaryJdText);
    } catch (primaryError) {
      const message =
        primaryError instanceof Error ? primaryError.message : "Blueprint generation failed.";

      if (!message.includes("valid JSON")) {
        throw primaryError;
      }

      blueprint = await generateBlueprintWithTrace(fallbackCvText, fallbackJdText, true);
    }

    const { error: updateError } = await supabase
      .from("interview_sessions")
      .update({ blueprint })
      .eq("id", sessionId);

    if (updateError) {
      throw new Error(updateError.message);
    }

    const redis = await ensureRedisConnection();
    const redisState: RedisInterviewState = {
      conversation: [],
      questionsAsked: 0,
      currentTopic: blueprint.topics_to_cover[0] ?? "general fit",
    };

    await redis.set(`session:${sessionId}`, JSON.stringify(redisState), "EX", 7200);

    return NextResponse.json({ blueprint });
  } catch (error) {
    logDetailedError("Blueprint route failed", error, {
      stage: "blueprint",
      supabaseHost: safeUrlHost(process.env.NEXT_PUBLIC_SUPABASE_URL),
      redisConfigured: Boolean(process.env.REDIS_URL),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    });

    const message =
      error instanceof Error ? error.message : "Failed to generate interview blueprint.";

    const status =
      message.includes("REDIS_URL") ||
      message.includes("Redis") ||
      message.includes("GEMINI_API_KEY")
        ? 500
        : 500;

    return NextResponse.json({ error: message }, { status });
  }
}
