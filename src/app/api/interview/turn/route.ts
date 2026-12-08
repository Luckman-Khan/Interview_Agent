import { NextResponse } from "next/server";

import { logDetailedError, safeUrlHost } from "@/lib/debug";
import { withGeminiFallback } from "@/lib/gemini";
import { langSmithMetadata, traceableIfConfigured } from "@/lib/langsmith";
import { ensureRedisConnection } from "@/lib/redis";
import { getSupabaseServerClient } from "@/lib/supabase";
import type {
  ConversationTurn,
  InterviewBlueprint,
  RedisInterviewState,
} from "@/types";

function parseRedisState(rawState: string | null) {
  if (!rawState) {
    throw new Error("Interview session state not found in Redis.");
  }

  return JSON.parse(rawState) as RedisInterviewState;
}

const recordInterviewTurnTrace = traceableIfConfigured(
  async (turn: {
    sessionId: string;
    turnNumber: number;
    priorTurns: number;
    userAnswerChars: number;
    assistantResponseChars: number;
    assistantResponsePreview: string;
    completed: boolean;
    topicsToCoverCount: number;
    currentTopic: string;
  }) => turn,
  {
    name: "stream_interview_turn",
    run_type: "llm",
    tags: ["gemini", "interview-turn", "streaming"],
    metadata: langSmithMetadata({
      route: "/api/interview/turn",
      provider: "google",
      model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    }),
    processInputs: (turn) => ({
      session_id: turn.sessionId,
      turn_number: turn.turnNumber,
      prior_turns: turn.priorTurns,
      user_answer_chars: turn.userAnswerChars,
      topics_to_cover_count: turn.topicsToCoverCount,
      current_topic: turn.currentTopic,
      redaction: "Raw candidate answers are not stored in LangSmith.",
    }),
    processOutputs: (turn) => ({
      assistant_response_chars: turn.assistantResponseChars,
      assistant_response_preview: turn.assistantResponsePreview,
      completed: turn.completed,
    }),
  },
);

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      sessionId?: string;
      userAnswer?: string;
    };

    const sessionId = body.sessionId?.trim();
    const userAnswer = body.userAnswer?.trim();

    if (!sessionId || !userAnswer) {
      return NextResponse.json(
        { error: "sessionId and userAnswer are required." },
        { status: 400 },
      );
    }

    const supabase = getSupabaseServerClient();
    const sessionResponse = await supabase
      .from("interview_sessions")
      .select("id, status, blueprint, cv_parsed_text, jd_text, job_title")
      .eq("id", sessionId)
      .single();

    const session = sessionResponse.data as {
      id: string;
      status: string;
      blueprint: InterviewBlueprint | null;
      cv_parsed_text: string | null;
      jd_text: string | null;
      job_title: string | null;
    } | null;

    if (sessionResponse.error || !session) {
      return NextResponse.json({ error: "Interview session not found." }, { status: 404 });
    }

    const blueprint = session.blueprint as InterviewBlueprint | null;

    if (!blueprint) {
      return NextResponse.json(
        { error: "Interview blueprint is not ready for this session." },
        { status: 400 },
      );
    }

    const redis = await ensureRedisConnection();
    const redisKey = `session:${sessionId}`;
    const redisState = parseRedisState(await redis.get(redisKey));
    const priorConversation: ConversationTurn[] = [...redisState.conversation];

    let questionForThisTurn = blueprint.opening_question;

    if (priorConversation.length === 0) {
      priorConversation.push({
        role: "assistant",
        content: blueprint.opening_question,
      });
    } else {
      const lastAssistantMessage = [...priorConversation]
        .reverse()
        .find((message) => message.role === "assistant");

      if (lastAssistantMessage) {
        questionForThisTurn = lastAssistantMessage.content;
      }
    }

    const conversationForPrompt: ConversationTurn[] = [
      ...priorConversation,
      { role: "user", content: userAnswer },
    ];

    const currentQuestionsAsked = redisState.questionsAsked;
    const currentTurnNumber = currentQuestionsAsked + 1;
    const targetTurns = blueprint.total_questions_target || 8;
    const isFinalTurn = currentTurnNumber >= targetTurns;

    let stageGuidance = "";
    if (isFinalTurn) {
      stageGuidance = `STAGE: FINAL CONCLUSION (Turn ${currentTurnNumber} of ${targetTurns})
- This is the final turn of the interview. Do NOT ask any new technical or scenario questions.
- Start with a warm, genuine acknowledgment of the candidate's last answer.
- Provide a professional, encouraging closing remark thanking them for their time, preparation, and insights.
- At the very end of your response, output on its own line:
INTERVIEW_COMPLETE`;
    } else if (currentTurnNumber <= 2) {
      stageGuidance = `STAGE 1: WARM-UP, RAPPORT & FOUNDATIONS (Turn ${currentTurnNumber} of ${targetTurns})
- Tone & Difficulty: Welcoming, conversational, foundational (Easy).
- Objective: Help the candidate settle into a comfortable, confident conversational flow.
- Focus: Explore the broad scope of their background, what they enjoy building, and their core technical stack.
- Target Topic: ${blueprint.topics_to_cover[0] ?? "Foundational background and core experience"}.`;
    } else if (currentTurnNumber <= 4) {
      stageGuidance = `STAGE 2: TECHNICAL EXECUTION & ARCHITECTURAL DEEP DIVE (Turn ${currentTurnNumber} of ${targetTurns})
- Tone & Difficulty: Substantive, analytical, focused on execution (Medium).
- Objective: Move steadily from high-level background into concrete technical depth. Drill into the "how" and "why".
- Focus: Pick up on a specific tool, architecture, or workflow the candidate brought up in their previous answer. Ask how they structured the solution, why they chose that pattern, and what practical trade-offs they considered.
- Target Topic: ${blueprint.topics_to_cover[1] ?? blueprint.topics_to_cover[0] ?? "Architecture and technical implementation"}.`;
    } else if (currentTurnNumber <= 6) {
      stageGuidance = `STAGE 3: STRESS-TESTING, EDGE CASES & CHALLENGING TRADE-OFFS (Turn ${currentTurnNumber} of ${targetTurns})
- Tone & Difficulty: Rigorous, curious, testing resilience and depth (Hard).
- Objective: Steadily increase cognitive complexity. Explore edge cases, performance bottlenecks, production failure modes, or probe skill gaps.
- Focus: Ask about a time an assumption broke, a major production incident, a tough compromise between velocity vs. quality, or probe this skill area: ${blueprint.skill_gaps?.slice(0, 2).join(", ") || "scaling trade-offs and edge cases"}.
- Target Topic: ${blueprint.topics_to_cover[2] ?? "Troubleshooting, trade-offs, and critical problem solving"}.`;
    } else {
      stageGuidance = `STAGE 4: SCENARIOS & STRATEGIC JUDGMENT (Turn ${currentTurnNumber} of ${targetTurns})
- Tone & Difficulty: Strategic, scenario-driven, high-level.
- Objective: Evaluate architectural foresight, system thinking, or collaboration when constraints clash.
- Focus: Pose a realistic situational dilemma tailored to the role (e.g., managing technical debt vs. critical feature deadlines, cross-team technical consensus, or scaling constraints).
- Target Topic: ${blueprint.topics_to_cover[3] ?? blueprint.topics_to_cover[2] ?? "Strategic judgment and system-level scenarios"}.`;
    }

    const systemPrompt = `You are a world-class, empathetic, and sharp technical interviewer conducting a live structured interview for the role of "${session.job_title ?? "Software Engineer"}".

CANDIDATE CV CONTEXT:
${session.cv_parsed_text ? `CV Summary:\n${session.cv_parsed_text}` : "CV: Not provided."}

JOB DESCRIPTION CONTEXT:
${session.jd_text ? `Job Description:\n${session.jd_text}` : "Job Description: Not provided."}

INTERVIEW BLUEPRINT:
- Role Summary: ${blueprint.role_summary}
- Topics to Cover: ${blueprint.topics_to_cover.join(" -> ")}
- Key Skill Gaps / Probes: ${blueprint.skill_gaps?.join(", ") || "None specified"}
- Watch Points / Red Flags: ${blueprint.red_flags?.join(", ") || "None specified"}
- Target Turns: ${targetTurns}

CURRENT INTERVIEW STATUS:
${stageGuidance}

CORE INTERVIEWING PRINCIPLES (CRITICAL FOR NATURAL CONVERSATIONAL FLOW):
1. ACTIVE LISTENING & CONVERSATIONAL CONNECTIVE TISSUE:
   - Always open your response with a brief, natural acknowledgment (1-2 sentences) of what the candidate just explained. Directly reflect a specific technical detail, decision, or insight they shared so they know they are truly being heard.
   - NEVER use formulaic, robotic transitions like "Thank you for that answer. Moving on to question 3...", "Good to know. Next question:", or "Understood."
   - DO NOT evaluate or grade their answers out loud (e.g., never say "Great answer, that is correct" or "You scored well on that"). Instead, use collegial remarks like "That makes practical sense—especially with real-time data constraints," or "I see how managing those dependencies could get complex."

2. NATURAL, STEADY BUILD-UP (NO QUESTION DUMPING):
   - Never abruptly jump across disconnected topics like a checklist inquisitor. Build a continuous, organic thread of conversation where each question flows naturally from what the candidate just told you.
   - Respect the current stage: start approachable and broad, then steadily increase depth into architecture, trade-offs, edge cases, and high-level scenarios.
   - If their previous answer was brief or surface-level, ask them to elaborate on a concrete example or decision point before advancing.

3. ASK EXACTLY ONE FOCUSED QUESTION:
   - Conclude your turn with exactly ONE clear, crisp question.
   - Never ask multi-barrelled questions (e.g., do NOT ask "How did you scale it, and how did you measure latency, and what did your team think?"). Keep it singular and focused so the candidate can give a rich, deep answer.

4. SPOKEN-VOICE OPTIMIZED:
   - This interview is converted into voice audio via text-to-speech. Keep your response in pure, fluid conversational prose.
   - Do NOT use markdown headers (###), bullet points, numbered lists, or bold asterisks (**).`;

    let fullResponse = "";

    const responseStream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();

        try {
          const { result: streamResult } = await withGeminiFallback(
            systemPrompt,
            (model) =>
              model.generateContentStream({
                contents: conversationForPrompt.map((message) => ({
                  role: message.role === "assistant" ? "model" : "user",
                  parts: [{ text: message.content }],
                })),
                generationConfig: {
                  maxOutputTokens: 1000,
                },
              }),
          );

          for await (const chunk of streamResult.stream) {
            const text = chunk.text();

            if (!text) {
              continue;
            }

            fullResponse += text;

            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ delta: text })}\n\n`),
            );
          }

          const updatedConversation: ConversationTurn[] = [
            ...conversationForPrompt,
            { role: "assistant", content: fullResponse },
          ];

          const nextQuestionsAsked = redisState.questionsAsked + 1;
          const nextTopicIndex = Math.min(
            nextQuestionsAsked,
            Math.max(blueprint.topics_to_cover.length - 1, 0),
          );
          const nextState: RedisInterviewState = {
            conversation: updatedConversation,
            questionsAsked: nextQuestionsAsked,
            currentTopic:
              blueprint.topics_to_cover[nextTopicIndex] ?? redisState.currentTopic,
          };
          const completed = fullResponse.includes("INTERVIEW_COMPLETE");

          try {
            await recordInterviewTurnTrace({
              sessionId,
              turnNumber: nextQuestionsAsked,
              priorTurns: priorConversation.length,
              userAnswerChars: userAnswer.length,
              assistantResponseChars: fullResponse.length,
              assistantResponsePreview: fullResponse.slice(0, 500),
              completed,
              topicsToCoverCount: blueprint.topics_to_cover.length,
              currentTopic: nextState.currentTopic,
            });
          } catch (traceError) {
            console.warn("LangSmith interview turn trace error (non-fatal):", traceError);
          }

          await redis.set(redisKey, JSON.stringify(nextState), "EX", 7200);

          const questionInsert = await supabase.from("interview_questions").insert({
            session_id: sessionId,
            question: questionForThisTurn,
            answer: userAnswer,
            turn_number: nextQuestionsAsked,
          });

          if (questionInsert.error) {
            throw new Error(questionInsert.error.message);
          }

          const nextStatus = completed ? "completed" : "active";

          const updateSession = await supabase
            .from("interview_sessions")
            .update({ status: nextStatus })
            .eq("id", sessionId);

          if (updateSession.error) {
            throw new Error(updateSession.error.message);
          }

          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ done: true })}\n\n`));
          controller.close();
        } catch (error) {
          logDetailedError("Interview stream failed", error, {
            stage: "interview-stream",
            sessionId,
            redisKey,
            questionForThisTurn,
            geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
          });
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                error:
                  error instanceof Error
                    ? error.message
                    : "Failed to stream interview response.",
              })}\n\n`,
            ),
          );
          controller.close();
        }
      },
    });

    return new Response(responseStream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    logDetailedError("Interview turn route failed", error, {
      stage: "interview-turn",
      supabaseHost: safeUrlHost(process.env.NEXT_PUBLIC_SUPABASE_URL),
      redisConfigured: Boolean(process.env.REDIS_URL),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    });

    const message =
      error instanceof Error ? error.message : "Failed to continue interview.";

    return NextResponse.json({ error: message }, { status: 500 });
  }
}
