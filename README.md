# Mock Interview Agent

A Next.js mock interview application that lets a user upload a CV, paste a job description, run a Gemini-powered interview, answer by typing or speaking, and receive a structured performance report.

The live flow is:

1. Upload a PDF CV and paste a job description
2. Parse the CV and store session data
3. Generate an interview blueprint with Gemini
4. Run the interview turn by turn
5. Read each question aloud with ElevenLabs TTS
6. Let the candidate answer by typing or recording voice
7. Transcribe recorded answers with ElevenLabs STT
8. Generate a final interview report with Gemini

## Features

- PDF CV upload and text extraction with `pdf-parse`
- Demo autofill flow with a bundled sample resume
- Gemini-based interview blueprint generation
- Gemini-based interview question flow
- ElevenLabs text-to-speech for spoken interview questions
- ElevenLabs speech-to-text for recorded answers
- Redis-backed interview session state
- Supabase-backed session, question, and report storage
- LangSmith tracing for blueprint, interview-turn, and report evaluation visibility
- Dark-theme interview and report experience
- Vercel Analytics integration

## Tech Stack

- Next.js 16
- React 19
- TypeScript
- Tailwind CSS 4
- Gemini (`@google/generative-ai`)
- ElevenLabs
- Supabase
- Redis (`ioredis`)
- LangSmith (`langsmith`)

## Project Structure

```text
src/
  app/
    page.tsx                              Landing page
    interview/[sessionId]/
      page.tsx                            Interview page loader
      InterviewClient.tsx                 Interview UI, TTS, STT, text fallback
    report/[sessionId]/
      page.tsx                            Report page loader
      ReportClient.tsx                    Report UI
    api/
      upload/route.ts                     CV upload, parse, session creation
      blueprint/route.ts                  Interview blueprint generation
      interview/
        turn/route.ts                     Interview turn streaming
        speak/route.ts                    ElevenLabs TTS proxy
        transcribe/route.ts               ElevenLabs STT proxy
      report/generate/route.ts            Final report generation
  lib/
    gemini.ts                             Gemini client and schemas
    langsmith.ts                          LangSmith tracing helper
    redis.ts                              Redis client
    supabase.ts                           Supabase clients
  types/
    index.ts                              Shared TypeScript types

public/
  demo/Luckman_AIResume.pdf               Bundled demo resume

supabase-schema.sql                       Database schema
```

## Environment Variables

Create a `.env.local` file in the project root.

```env
GEMINI_API_KEY=your_gemini_api_key
GEMINI_API_KEY_PRIMARY=your_primary_gemini_api_key
GEMINI_API_KEY_FALLBACK=your_fallback_gemini_api_key
GEMINI_MODEL=gemini-3.8-flash
GEMINI_FALLBACK_MODEL=gemini-3.5-flash-lite
GEMINI_RETRY_ATTEMPTS=1
GEMINI_RETRY_BASE_DELAY_MS=500

NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=your_supabase_anon_key
SUPABASE_SERVICE_ROLE_KEY=your_supabase_service_role_key

REDIS_URL=rediss://default:your_password@your_host.upstash.io:6379

ELEVENLABS_API_KEY=your_elevenlabs_api_key
ELEVENLABS_VOICE_ID=your_elevenlabs_voice_id

LANGSMITH_TRACING=false
LANGSMITH_API_KEY=your_langsmith_api_key
LANGSMITH_PROJECT=mock-interview-agent-local
LANGSMITH_ENDPOINT=https://api.smith.langchain.com
LANGSMITH_WORKSPACE_ID=
```

Notes:

- `GEMINI_API_KEY_PRIMARY` and `GEMINI_API_KEY_FALLBACK` are optional. For backward compatibility, `GEMINI_API_KEY` is used as the primary key when `GEMINI_API_KEY_PRIMARY` is empty.
- The app tries each configured key and then the fallback model. Keys are never sent to the browser or LangSmith.
- `GEMINI_MODEL` is optional. The app defaults to `gemini-3.8-flash`.
- Gemini requests retry transient `429`, `5xx`, overload, and high-demand errors before switching to `GEMINI_FALLBACK_MODEL`.
- `GEMINI_RETRY_ATTEMPTS` controls retries per model, and `GEMINI_RETRY_BASE_DELAY_MS` controls the exponential backoff base delay.
- `ELEVENLABS_VOICE_ID` controls the interview voice used by `/api/interview/speak`.
- Set `LANGSMITH_TRACING=true` only when you want traces sent to LangSmith.
- `LANGSMITH_WORKSPACE_ID` is only needed if your LangSmith API key is scoped to an organization workspace.
- Keep `.env.local` out of version control.

## Setup

1. Install dependencies

```bash
npm install
```

2. Apply the database schema

Run `supabase-schema.sql` in your Supabase SQL editor.

3. Start the app

```bash
npm run dev
```

4. Open the app

```text
http://localhost:3000
```

## Demo Flow

The landing page includes an `Autofill Demo details` action.

When used, the app:

- fills the role and job description
- uses the bundled sample resume
- lets reviewers try the interview without searching for files first

## How the Interview Works

### 1. Upload

`/api/upload`

- validates the uploaded PDF
- parses the CV text with `pdf-parse`
- stores the parsed CV text and session in Supabase

### 2. Blueprint

`/api/blueprint`

- sends the CV and job description to Gemini
- creates a structured blueprint:
  - role summary
  - topics to cover
  - skill gaps
  - red flags
  - opening question
  - difficulty progression

### 3. Interview

`/api/interview/turn`

- uses the saved blueprint, CV summary, job description, and conversation history
- streams one question at a time
- probes deeper when answers are vague
- ends after the configured question count

### 4. Voice Layer

`/api/interview/speak`

- converts each assistant question into audio using ElevenLabs TTS

`/api/interview/transcribe`

- sends recorded audio to ElevenLabs STT
- returns transcript text for the answer box

### 5. Report

`/api/report/generate`

- evaluates the finished interview with Gemini
- stores the report in Supabase
- returns the structured report to the UI

## LangSmith Evaluation Plan

LangSmith is wired in as the observability and evaluation layer for the AI parts of the prototype.

1. Trace the three critical AI stages:
   blueprint generation, streamed interview turns, and final report generation.

2. Redact sensitive inputs:
   raw CV text, job descriptions, transcripts, and candidate answers are not logged as raw LangSmith inputs. The traces store lengths, counts, route metadata, model metadata, and compact output summaries.

3. Use the traces for debugging:
   in LangSmith, filter by the project name and tags such as `blueprint`, `interview-turn`, and `report` to inspect failures, latency, completion behavior, and report scores.

4. Add structured evaluation datasets later:
   create LangSmith datasets with sample CV/JD/interview transcript cases, then compare generated blueprints and reports against expected behavior before changing prompts or models.

5. Add online evaluators later:
   once the prompts stabilize, configure LangSmith online evaluators for JSON validity, report completeness, question quality, and whether the interview asks exactly one question per turn.

## LangSmith Setup

### Local development

1. Create or update `.env.local` from `.env.example`.

2. Add your LangSmith values:

```env
LANGSMITH_TRACING=true
LANGSMITH_API_KEY=ls_your_key_here
LANGSMITH_PROJECT=mock-interview-agent-local
LANGSMITH_ENDPOINT=https://api.smith.langchain.com
```

3. If your LangSmith key is workspace-scoped, also set:

```env
LANGSMITH_WORKSPACE_ID=your_workspace_id
```

4. Restart the dev server after editing `.env.local`.

```bash
npm run dev
```

5. Run the app flow and check LangSmith for traces named:

- `generate_interview_blueprint`
- `stream_interview_turn`
- `generate_interview_report`

### Vercel deployment

Add these environment variables in Vercel Project Settings -> Environment Variables:

```text
LANGSMITH_TRACING=true
LANGSMITH_API_KEY=ls_your_key_here
LANGSMITH_PROJECT=mock-interview-agent-production
LANGSMITH_ENDPOINT=https://api.smith.langchain.com
LANGSMITH_WORKSPACE_ID=only_if_required
```

Use `Production`, `Preview`, and `Development` scopes if you want traces from all deployed environments. Use different `LANGSMITH_PROJECT` names for preview and production if you want cleaner separation.

After adding or changing Vercel environment variables, redeploy the project. Existing deployments do not automatically receive changed environment variables.

## Current Behaviour Notes

- The interview flow is adaptive, but the overall system is still mostly linear:
  upload -> blueprint -> interview -> report
- The first question is intentionally kept broad and easier than later questions
- Voice and typed answers coexist; typing remains the fallback path
- Silent voice captures can auto-send after transcription, while manual mic stops leave the text editable

## Scripts

```bash
npm run dev
npm run build
npm run start
npm run lint
```

## Known Limitations

- The interview loop is prompt-driven, not a full agentic controller
- Voice quality and transcription accuracy depend on browser mic support and ElevenLabs responses
- The `elevenlabs` package currently shows a deprecation warning, but the app uses direct `fetch` calls for the ElevenLabs routes
- Authentication is still prototype-level
- The report is rendered in-app rather than exported as a PDF

## Useful Files

- [src/app/page.tsx](C:/Projects/Interview_Agent/GPT_5.4/src/app/page.tsx)
- [src/app/api/blueprint/route.ts](C:/Projects/Interview_Agent/GPT_5.4/src/app/api/blueprint/route.ts)
- [src/app/api/interview/turn/route.ts](C:/Projects/Interview_Agent/GPT_5.4/src/app/api/interview/turn/route.ts)
- [src/app/api/interview/speak/route.ts](C:/Projects/Interview_Agent/GPT_5.4/src/app/api/interview/speak/route.ts)
- [src/app/api/interview/transcribe/route.ts](C:/Projects/Interview_Agent/GPT_5.4/src/app/api/interview/transcribe/route.ts)
- [src/app/api/report/generate/route.ts](C:/Projects/Interview_Agent/GPT_5.4/src/app/api/report/generate/route.ts)
