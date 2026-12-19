import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  CoreloopError,
  createEngine,
  generateProseResult,
  generateStructuredResult,
  streamProseResult,
  type CoreloopEvent,
  type Engine,
} from "../src/index.ts";

// v2 is supported by all three SDK majors. Use the real SDK adapters and
// simulate only the last hop to the provider.
const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };
const identity = {
  specificationVersion: "v2",
  provider: "test",
  modelId: "requested",
  supportedUrls: {},
};

type Options = { abortSignal?: AbortSignal; maxOutputTokens?: number };

function reply(text: string, finishReason = "stop", counts: Partial<typeof usage> = usage) {
  return {
    ...identity,
    doGenerate: async () => ({
      content: [{ type: "text", text }],
      finishReason,
      response: { modelId: "actual" },
      usage: counts,
      warnings: [],
    }),
  } as never;
}

function streaming(tail: unknown[], chunks = ["a ", "b", "\n```"]) {
  return {
    ...identity,
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "1" });
          for (const delta of chunks) controller.enqueue({ type: "text-delta", id: "1", delta });
          controller.enqueue({ type: "text-end", id: "1" });
          for (const part of tail) controller.enqueue(part);
          controller.close();
        },
      }),
    }),
  } as never;
}

const finish = (finishReason: string) => ({ type: "finish", finishReason, usage });
const prompt = "lyrics";

test("only a clean stop with non-empty prose yields output, with normalized metadata", async () => {
  const engine = createEngine({ model: reply(" word \n```") });
  const compatible: Engine = engine;
  assert.equal(await compatible.generateProse({ prompt }), "word");
  const complete = await engine.generateProseResult({ prompt });
  assert.equal(complete.status, "complete");
  assert.equal(complete.output, "word");
  assert.equal(complete.modelId, "actual");
  assert.equal(complete.finishReason, "stop");
  assert.deepEqual(complete.usage, usage);
  assert.ok(complete.elapsedMs >= 0);
  for (const reason of ["length", "content-filter", "tool-calls", "other", "error"]) {
    const partial = await engine.with({ model: reply("abc", reason) }).generateProseResult({ prompt });
    assert.equal(partial.status, "incomplete");
    assert.equal(partial.reason, reason);
    assert.deepEqual(partial.usage, usage);
    assert.equal("output" in partial, false);
  }
  const empty = await generateProseResult({ model: reply(" ```", "stop", {}), prompt });
  assert.equal(empty.status, "incomplete");
  assert.equal(empty.reason, "empty");
  assert.equal(empty.usage, null);
});

test("the detailed call forwards cancellation, token limits and a zero retry budget", async () => {
  const controller = new AbortController();
  const calls: Options[] = [];
  const model = {
    ...identity,
    doGenerate: async (call: Options) => {
      calls.push(call);
      throw Object.assign(new Error("SECRET"), {
        [Symbol.for("vercel.ai.error.AI_APICallError")]: true,
        isRetryable: true,
      });
    },
  } as never;
  const seen: CoreloopEvent[] = [];
  await assert.rejects(generateProseResult({
    model, prompt, maxRetries: 0, maxOutputTokens: 17, abortSignal: controller.signal,
    onEvent: event => seen.push(event),
  }), (err: unknown) => err instanceof CoreloopError && err.reason === "api-error");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.maxOutputTokens, 17);
  assert.ok(calls[0]?.abortSignal);
  assert.equal(seen.length, 1);
  assert.doesNotMatch(JSON.stringify(seen), /SECRET/);
});

test("structured validation sees sanitized JSON once, even with a Zod transform", async () => {
  let transformations = 0;
  const schema = z.object({ quote: z.string().min(1) }).transform(({ quote }) => {
    transformations++;
    return { original: quote };
  });
  const model = reply(JSON.stringify({ quote: " word ```" }));
  const result = await createEngine({ model }).generateStructuredResult({ prompt, schema });
  assert.equal(result.status, "complete");
  assert.equal(result.output.original, "word");
  assert.equal(transformations, 1);
  const raw = await generateStructuredResult({ model, prompt, schema, sanitize: false });
  assert.equal(raw.status, "complete");
  assert.deepEqual(raw.output, { original: " word ```" });
  assert.equal(transformations, 2);
  for (const quote of ["   ", "```"]) {
    const model = reply(JSON.stringify({ quote }));
    await assert.rejects(generateStructuredResult({ model, prompt, schema }), CoreloopError);
  }
  assert.equal(transformations, 2);
});

test("valid and truncated JSON both retain length and usage without a persistable result", async () => {
  const schema = z.object({ quote: z.string() });
  for (const text of ['{"quote":"word"}', '{"quote":']) {
    const result = await generateStructuredResult({ model: reply(text, "length"), prompt, schema });
    assert.equal(result.status, "incomplete");
    assert.equal(result.reason, "length");
    assert.deepEqual(result.usage, usage);
    assert.equal("output" in result, false);
  }
  await assert.rejects(generateStructuredResult({ model: reply("{"), prompt, schema }), CoreloopError);
});

test("preview is raw, the independent result is sanitized and usable only after stop", async () => {
  const engine = createEngine({ model: streaming([finish("stop")]) });
  const stream = engine.streamProseResult({ prompt });
  const final = await stream.result; // no preview reader needed
  assert.equal(final.status, "complete");
  assert.equal(final.output, "a b");
  assert.deepEqual(final.usage, usage);
  const seen = [];
  for await (const chunk of stream.textStream) seen.push(chunk);
  assert.deepEqual(seen, ["a ", "b", "\n```"]);
});

test("truncation and an EOF without a finish event never yield a final lyric", async () => {
  for (const tail of [[], [finish("length")]]) {
    const stream = streamProseResult({ model: streaming(tail), prompt });
    let preview = "";
    for await (const chunk of stream.textStream) preview += chunk;
    assert.ok(preview.startsWith("a b"));
    const result = await stream.result;
    assert.equal(result.status, "incomplete");
    assert.notEqual(result.finishReason, "stop");
    assert.equal("output" in result, false);
  }
});

test("an error after partial content fails both consumers and reports once", async () => {
  const seen: CoreloopEvent[] = [];
  const stream = streamProseResult({
    model: streaming([{ type: "error", error: new Error("SECRET") }]),
    prompt,
    onEvent: event => seen.push(event),
  });
  await assert.rejects(async () => {
    for await (const _ of stream.textStream) void _;
  }, CoreloopError);
  await assert.rejects(stream.result, CoreloopError);
  assert.equal(seen.length, 1);
  assert.doesNotMatch(JSON.stringify(seen), /SECRET/);
});

test("abort and timeout are distinct even before any token arrives", async () => {
  for (const name of ["AbortError", "TimeoutError"]) {
    const controller = new AbortController();
    controller.abort(new DOMException("reason", name));
    const result = await streamProseResult({
      model: streaming([finish("stop")]), prompt, abortSignal: controller.signal,
    }).result;
    assert.equal(result.status, "incomplete");
    assert.equal(result.reason, name === "AbortError" ? "aborted" : "timeout");
    assert.equal("output" in result, false);
  }
});

test("abort after a preview never completes, even if the provider returns a late stop", async () => {
  const controller = new AbortController();
  let finishCall!: () => void;
  const model = {
    ...identity,
    doStream: async () => ({
      stream: new ReadableStream({
        start(s) {
          s.enqueue({ type: "stream-start", warnings: [] });
          s.enqueue({ type: "text-start", id: "1" });
          s.enqueue({ type: "text-delta", id: "1", delta: "preview" });
          finishCall = () => {
            s.enqueue({ type: "text-end", id: "1" });
            s.enqueue(finish("stop"));
            s.close();
          };
        },
      }),
    }),
  } as never;
  const stream = streamProseResult({ prompt, model, abortSignal: controller.signal });
  for await (const text of stream.textStream) {
    assert.equal(text, "preview");
    controller.abort();
    finishCall();
  }
  const final = await stream.result;
  assert.equal(final.status, "incomplete");
  assert.equal(final.reason, "aborted");
  assert.equal("output" in final, false);
});
