// The one place the engine talks to a model.
//
// Wraps the Vercel AI SDK so that every call in an app gets the same three
// things: artifacts stripped from the output, failures typed as CoreloopError, and
// an optional stream of partial objects for UIs that fill in as they go.
//
// The model itself is always supplied by the caller — this package never picks
// a provider, reads an env var, or holds an API key.

import {
  generateObject, generateText, jsonSchema, NoObjectGeneratedError,
  NoOutputGeneratedError, streamObject, streamText, zodSchema,
} from "ai";
import type { z } from "zod";
import { CoreloopError } from "./errors.ts";
import type { CoreloopEventHandler, EventStage } from "./events.ts";
import { sanitizeDeep, sanitizeText } from "./sanitize.ts";

/** The AI SDK's model handle. Kept loose so any SDK v5–v7 model works. */
export type ModelLike = Parameters<typeof generateObject>[0]["model"];

export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

/** What every call to the model carries, schema or no schema. */
export type ModelRequest = {
  model: ModelLike;
  prompt: string;
  system?: string;
  temperature?: number;
  abortSignal?: AbortSignal;
  maxOutputTokens?: number;
  maxRetries?: number;
  /** Strip model artifacts from every string in the result. Default: true. */
  sanitize?: boolean;
  /**
   * Where in the loop this call sits. Only used to label failures — a product
   * tuning its prompts needs to know WHICH stage is failing, not just that
   * something did.
   */
  stage?: EventStage;
  onEvent?: CoreloopEventHandler;
};

export type StructuredRequest<T> = ModelRequest & {
  schema: z.ZodType<T>;
};

export type StructuredResultRequest<T> = ModelRequest & {
  // Input is generic #3 on Zod 3 and #2 on Zod 4. Only constrain output
  // so schemas that transform into a different type infer T on both majors.
  schema: z.ZodType<T, any, any> & { readonly _output: T };
};

/**
 * A call with no schema. Lyrics, a draft, a prompt for another tool — output
 * whose whole value is that it is prose, and which a schema would only wrap in
 * a single field.
 */
export type ProseRequest = ModelRequest;

export type StreamStructuredRequest<T> = StructuredRequest<T> & {
  /** Called for each partial object while the response streams in. */
  onPartial?: (partial: DeepPartial<T>) => void;
};

function assertUsable(req: { model: unknown; prompt: string }): void {
  if (!req.model) {
    throw new CoreloopError("not-configured", "No model was supplied to the engine.");
  }
  if (!req.prompt?.trim()) {
    throw new CoreloopError("empty-input", "The prompt is empty — nothing to generate from.");
  }
}

function asApiError(err: unknown): CoreloopError {
  if (err instanceof CoreloopError) return err;
  return new CoreloopError("api-error", "The model call failed or returned an unusable result.", {
    cause: err,
  });
}

function reportFailure(req: { stage?: EventStage; onEvent?: CoreloopEventHandler }, err: CoreloopError): CoreloopError {
  req.onEvent?.({
    type: "generation.failed",
    stage: req.stage ?? "verbalize",
    reason: err.reason,
    at: Date.now(),
  });
  return err;
}

function finish<T>(object: T, sanitize: boolean | undefined): T {
  return sanitize === false ? object : sanitizeDeep(object);
}

function callOptions(req: ModelRequest): Record<string, unknown> {
  return {
    model: req.model,
    ...(req.system ? { system: req.system } : {}),
    prompt: req.prompt,
    ...(req.temperature != null ? { temperature: req.temperature } : {}),
    ...(req.abortSignal ? { abortSignal: req.abortSignal } : {}),
    ...(req.maxOutputTokens != null ? { maxOutputTokens: req.maxOutputTokens } : {}),
    ...(req.maxRetries != null ? { maxRetries: req.maxRetries } : {}),
  };
}

/** Generate one structured object. Throws CoreloopError on any failure. */
export async function generateStructured<T>(req: StructuredRequest<T>): Promise<T> {
  try {
    assertUsable(req);
  } catch (err) {
    throw reportFailure(req, asApiError(err));
  }
  try {
    // The AI SDK's own schema generics vary across major versions; the runtime
    // contract (zod schema in, validated object out) does not.
    const { object } = await generateObject({
      ...callOptions(req),
      schema: req.schema,
    } as never);
    return finish(object as T, req.sanitize);
  } catch (err) {
    throw reportFailure(req, asApiError(err));
  }
}

/**
 * Stream a structured object, reporting partials as they arrive. Resolves with
 * the same validated, sanitized object generateStructured would return.
 *
 * Partials are deliberately NOT sanitized: they are transient UI state, and
 * trimming a half-arrived string makes it jump around while it streams.
 */
export async function streamStructured<T>(req: StreamStructuredRequest<T>): Promise<T> {
  try {
    assertUsable(req);
  } catch (err) {
    throw reportFailure(req, asApiError(err));
  }
  try {
    const { partialObjectStream, object: finalObject } = streamObject({
      ...callOptions(req),
      schema: req.schema,
    } as never);

    if (req.onPartial) {
      for await (const partial of partialObjectStream) {
        req.onPartial(partial as DeepPartial<T>);
      }
    }
    return finish((await finalObject) as T, req.sanitize);
  } catch (err) {
    throw reportFailure(req, asApiError(err));
  }
}

/**
 * Generate text with no schema around it.
 *
 * Named for what it produces rather than mirroring the SDK's `generateText`,
 * because an app that imports both would otherwise have two functions of the
 * same name doing subtly different things.
 */
export async function generateProse(req: ProseRequest): Promise<string> {
  try {
    assertUsable(req);
  } catch (err) {
    throw reportFailure(req, asApiError(err));
  }
  try {
    const { text } = await generateText(callOptions(req) as never);
    return req.sanitize === false ? text : sanitizeText(text);
  } catch (err) {
    throw reportFailure(req, asApiError(err));
  }
}

export type ProseStream = {
  /**
   * Chunks as they arrive, NOT sanitized — a half-arrived line trimmed on every
   * chunk jumps around while it streams.
   */
  textStream: AsyncIterable<string>;
  /** The whole text, sanitized, once the stream ends. */
  text: Promise<string>;
  /**
   * The stream as an HTTP response, for a route that pipes straight to the
   * browser. This path never reaches `text`, so nothing sanitizes it — sanitize
   * on the way back in, when the client posts the finished text for storage.
   * A failure mid-flight ends the response early, as it does in the SDK — the
   * reader cannot tell that from a finished one, so `onEvent` is where a route
   * on this path learns it happened. It fires whether or not anyone reads the
   * result; a route that must branch on it in code reads `text`.
   */
  toTextStreamResponse: () => Response;
};

/**
 * Stream text with no schema around it.
 *
 * Returns synchronously, like the SDK does, so a route can hand the stream to a
 * Response before the first token exists. Failures still arrive as
 * CoreloopError — on the iteration or on `text`, whichever the caller reads —
 * and are reported once, not once per consumer.
 */
export function streamProse(req: ProseRequest): ProseStream {
  try {
    assertUsable(req);
  } catch (err) {
    throw reportFailure(req, asApiError(err));
  }

  let reported = false;
  const fail = (err: unknown): CoreloopError => {
    const wrapped = asApiError(err);
    if (reported) return wrapped;
    reported = true;
    return reportFailure(req, wrapped);
  };

  // The SDK does not throw a mid-stream provider failure into textStream: the
  // stream simply ends. A lyric sheet that stops after two lines then looks
  // exactly like a finished one, so catch the error here and raise it at the
  // end of the iteration instead.
  let streamError: unknown = null;
  let result: ReturnType<typeof streamText>;
  try {
    result = streamText({
      ...callOptions(req),
      onError: ({ error }: { error: unknown }) => {
        streamError = error;
        // Report it the moment it happens, not when someone asks. A route that
        // pipes the stream straight to the browser reads neither `text` nor
        // `textStream`, and this handler has replaced the SDK's own — which at
        // least logged. Without this line that failure leaves no trace at all:
        // the reader sees a lyric sheet that stops, and the server sees nothing.
        fail(error);
      },
    } as never);
  } catch (err) {
    throw fail(err);
  }

  const text = (async () => {
    try {
      const whole = await result.text;
      if (streamError) throw streamError;
      return req.sanitize === false ? whole : sanitizeText(whole);
    } catch (err) {
      // Prefer the provider's own error: the SDK's "No output generated" says
      // only that nothing arrived, not why.
      throw fail(streamError ?? err);
    }
  })();
  // A caller that only pipes the stream never awaits this one; without a
  // handler its rejection would surface as an unhandled rejection and take the
  // process down. The rejection is still there for a caller that does await.
  text.catch(() => {});

  return {
    textStream: (async function* () {
      try {
        for await (const chunk of result.textStream) yield chunk;
      } catch (err) {
        throw fail(err);
      }
      if (streamError) throw fail(streamError);
    })(),
    text,
    toTextStreamResponse: () => result.toTextStreamResponse(),
  };
}

/** Stable fields across SDK majors. Missing usage is not a free call. */
export type GenerationUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
};

type FinishReason = "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other" | "unknown";
type IncompleteReason = Exclude<FinishReason, "stop"> | "empty" | "aborted" | "timeout";

/** Only a finished, validated generation carries a persistable output. */
export type GenerationResult<T> = {
  modelId: string;
  usage: GenerationUsage | null;
  elapsedMs: number;
} & (
  | { status: "complete"; finishReason: "stop"; output: T }
  | { status: "incomplete"; finishReason: FinishReason; reason: IncompleteReason }
);

type Metadata = {
  finishReason?: string;
  response?: { modelId?: string };
  usage?: Partial<GenerationUsage>;
};

function tokenCounts(usage: Metadata["usage"]): GenerationUsage | null {
  if (usage?.inputTokens == null && usage?.outputTokens == null && usage?.totalTokens == null) return null;
  return {
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    totalTokens: usage.totalTokens ?? null,
  };
}

function normalizeFinish(reason: string | undefined): FinishReason {
  switch (reason) {
    case "stop": case "length": case "content-filter": case "tool-calls": case "error": case "other":
      return reason;
    default: return "unknown";
  }
}

function cancellation(signal: AbortSignal | undefined): "aborted" | "timeout" | undefined {
  if (signal?.aborted) return signal.reason?.name === "TimeoutError" ? "timeout" : "aborted";
}

/**
 * Do not even parse truncated output. A valid JSON prefix (or a parse error)
 * is not a substitute for the model's stop signal.
 */
async function detailed<T>(
  req: ModelRequest,
  run: () => Promise<Metadata & { read: () => T | Promise<T>; aborted?: boolean }>,
): Promise<GenerationResult<T>> {
  const start = Date.now();
  const metadata = (data: Metadata) => ({
    modelId: data.response?.modelId ?? (typeof req.model === "string" ? req.model : req.model.modelId),
    usage: tokenCounts(data.usage),
    elapsedMs: Date.now() - start,
  });
  function incomplete(reason: IncompleteReason, data: Metadata): GenerationResult<T> {
    req.onEvent?.({ type: "generation.failed", stage: req.stage ?? "verbalize", reason, at: Date.now() });
    return { status: "incomplete", reason, finishReason: normalizeFinish(data.finishReason), ...metadata(data) };
  }

  try {
    assertUsable(req);
    const before = cancellation(req.abortSignal);
    if (before) return incomplete(before, {});
    const data = await run();
    const cancelled = cancellation(req.abortSignal);
    if (cancelled || data.aborted) return incomplete(cancelled ?? "aborted", data);
    const finishReason = normalizeFinish(data.finishReason);
    if (finishReason !== "stop") return incomplete(finishReason, data);
    const output = await data.read();
    const after = cancellation(req.abortSignal);
    if (after) return incomplete(after, data);
    if (typeof output === "string" && !output.trim()) return incomplete("empty", data);
    return { status: "complete", finishReason, output, ...metadata(data) };
  } catch (err) {
    const cancelled = cancellation(req.abortSignal);
    if (cancelled && req.model) return incomplete(cancelled, {});
    // generateObject throws on a truncated JSON body before it returns a result.
    if (NoObjectGeneratedError.isInstance(err)) {
      const reason = normalizeFinish(err.finishReason);
      if (reason !== "stop") return incomplete(reason, err);
      if (!err.text?.trim()) return incomplete("empty", err);
    }
    if (NoOutputGeneratedError.isInstance(err)) return incomplete("unknown", {});
    throw reportFailure(req, asApiError(err));
  }
}

export function generateProseResult(req: ProseRequest): Promise<GenerationResult<string>> {
  return detailed(req, async () => {
    const result = await generateText(callOptions(req) as never);
    return {
      finishReason: result.finishReason,
      response: result.response,
      usage: result.usage,
      read: () => req.sanitize === false ? result.text : sanitizeText(result.text),
    };
  });
}

export function generateStructuredResult<T>(req: StructuredResultRequest<T>): Promise<GenerationResult<T>> {
  return detailed<T>(req, async () => {
    // Give the provider its JSON contract, then validate the sanitized value
    // here. Passing Zod directly AND parsing again would run transforms twice.
    const schema = jsonSchema(await zodSchema(req.schema).jsonSchema);
    const result = await generateObject({ ...callOptions(req), schema } as never);
    return {
      finishReason: result.finishReason,
      response: result.response,
      usage: result.usage,
      read: () => req.schema.parseAsync(finish(result.object, req.sanitize)),
    };
  });
}

export type ProseResultStream = {
  /** Unsanitized preview only. EOF does not imply success. */
  textStream: AsyncIterable<string>;
  /** Settles even if no preview is consumed. */
  result: Promise<GenerationResult<string>>;
};

export function streamProseResult(req: ProseRequest): ProseResultStream {
  let stream: ReturnType<typeof streamText> | undefined;
  const result = detailed(req, async () => {
    // The SDK logs raw provider errors by default. Consume its typed events
    // instead, reporting one failure even if both consumers await the call.
    stream = streamText({ ...callOptions(req), onError: () => {} } as never);
    let text = "";
    const data: Metadata & { aborted?: boolean } = {};
    let failure: { error: unknown } | undefined;
    for await (const part of stream.fullStream) {
      switch (part.type) {
        case "text-delta": text += part.text; break;
        case "error": failure ??= part; break;
        case "abort": data.aborted = true; break;
        case "finish-step":
          data.response = part.response;
          data.usage = part.usage;
          break;
        case "finish":
          data.finishReason = part.finishReason;
          data.usage = part.totalUsage;
          break;
      }
    }
    if (failure) throw failure.error;
    return { ...data, read: () => req.sanitize === false ? text : sanitizeText(text) };
  });
  result.catch(() => {}); // a preview-only consumer may never read result
  return {
    textStream: (async function* () {
      try {
        if (stream) yield* stream.textStream;
      } catch (err) {
        // The result owns error reporting and cancellation classification.
        const final = await result;
        if (final.status === "complete") throw asApiError(err);
        return;
      }
      await result;
    })(),
    result,
  };
}
