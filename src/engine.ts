// Binding the model once, instead of at every call site.
//
// This package never picks a provider, reads an env var, or holds an API key —
// the model belongs to the app, so every entry point takes it as an argument.
// That boundary is right and the repetition it causes is not: an app threads
// the same `model` (and the same event recorder) through every route it owns,
// and the day it wants a cheaper model for one stage it edits all of them.
//
// So bind the defaults once and keep passing them explicitly wherever a call
// wants something else. What is bound is a model HANDLE the app already built —
// not a key, not a provider choice — so the boundary is unchanged.

import type { CoreloopEventHandler } from "./events.ts";
import {
  generateProse,
  generateProseResult,
  generateStructuredResult,
  streamProseResult,
  type GenerationResult,
  type ProseResultStream,
  generateStructured,
  streamProse,
  streamStructured,
  type ModelLike,
  type ProseRequest,
  type ProseStream,
  type StreamStructuredRequest,
  type StructuredRequest,
  type StructuredResultRequest,
} from "./generate.ts";
import { askNextQuestion, type AskNextQuestionArgs, type InterviewStep } from "./interview.ts";

export type EngineDefaults = {
  model: ModelLike;
  temperature?: number;
  /** Receives every event the bound calls emit, unless a call brings its own. */
  onEvent?: CoreloopEventHandler;
  sanitize?: boolean;
};

/** A request with the engine's defaults filled in — pass any of them to override. */
export type Bound<A> = Omit<A, "model"> & { model?: ModelLike };

export type Engine = {
  /** What this engine fills in. Read it when calling something it does not wrap. */
  readonly defaults: Readonly<EngineDefaults>;
  generateStructured<T>(req: Bound<StructuredRequest<T>>): Promise<T>;
  streamStructured<T>(req: Bound<StreamStructuredRequest<T>>): Promise<T>;
  generateProse(req: Bound<ProseRequest>): Promise<string>;
  streamProse(req: Bound<ProseRequest>): ProseStream;
  askNextQuestion(args: Bound<AskNextQuestionArgs>): Promise<InterviewStep>;
  /** A second engine with some defaults replaced — a cheaper model for one stage. */
  with(overrides: Partial<EngineDefaults>): Engine;
};

/** A factory-created engine. Existing custom Engine implementations remain valid. */
export type DetailedEngine = Omit<Engine, "with"> & {
  generateStructuredResult<T>(req: Bound<StructuredResultRequest<T>>): Promise<GenerationResult<T>>;
  generateProseResult(req: Bound<ProseRequest>): Promise<GenerationResult<string>>;
  streamProseResult(req: Bound<ProseRequest>): ProseResultStream;
  with(overrides: Partial<EngineDefaults>): DetailedEngine;
};

type Common = { model?: ModelLike; temperature?: number; onEvent?: CoreloopEventHandler };

/**
 * An explicit argument always wins; `undefined` means "not given", so a call
 * cannot un-set a default by passing undefined for it. Temperature is compared
 * against null rather than truthiness — 0 is a temperature people actually use.
 */
function withDefaults<A extends Common>(defaults: EngineDefaults, args: A): A {
  // Assign on a fresh copy to avoid multiplying the SDK's model-id union
  // with each conditional spread on older peer versions.
  const bound = { ...args };
  bound.model ??= defaults.model;
  if (defaults.temperature != null) bound.temperature ??= defaults.temperature;
  if (defaults.onEvent != null) bound.onEvent ??= defaults.onEvent;
  return bound;
}

/**
 * Bind a model (and optionally a temperature, an event handler, and the
 * sanitize setting) to the calls that take one.
 *
 * ```ts
 * const engine = createEngine({ model: google("gemini-2.5-flash"), onEvent: recorder.record });
 * await engine.generateStructured({ schema, prompt });
 * await engine.with({ model: google("gemini-2.5-pro") }).generateStructured({ schema, prompt });
 * ```
 *
 * Failures stay exactly where they were: an engine built without a usable model
 * throws `not-configured` when it is CALLED, not when it is created, so an app
 * that constructs one before it knows the key fails at the same point it does today.
 */
export function createEngine(defaults: EngineDefaults): DetailedEngine {
  const frozen: Readonly<EngineDefaults> = Object.freeze({ ...defaults });

  const forGeneration = <A extends Common & { sanitize?: boolean }>(args: A): A => ({
    ...withDefaults(frozen, args),
    ...(args.sanitize == null && frozen.sanitize != null ? { sanitize: frozen.sanitize } : {}),
  });

  return {
    defaults: frozen,
    generateStructuredResult<T>(req: Bound<StructuredResultRequest<T>>) {
      return generateStructuredResult(forGeneration(req) as StructuredResultRequest<T>);
    },
    generateProseResult(req) {
      return generateProseResult(forGeneration(req) as ProseRequest);
    },
    streamProseResult(req) {
      return streamProseResult(forGeneration(req) as ProseRequest);
    },
    generateStructured<T>(req: Bound<StructuredRequest<T>>) {
      return generateStructured(forGeneration(req) as StructuredRequest<T>);
    },
    streamStructured<T>(req: Bound<StreamStructuredRequest<T>>) {
      return streamStructured(forGeneration(req) as StreamStructuredRequest<T>);
    },
    generateProse(req: Bound<ProseRequest>) {
      return generateProse(forGeneration(req) as ProseRequest);
    },
    streamProse(req: Bound<ProseRequest>) {
      return streamProse(forGeneration(req) as ProseRequest);
    },
    askNextQuestion(args: Bound<AskNextQuestionArgs>) {
      return askNextQuestion(withDefaults(frozen, args) as AskNextQuestionArgs);
    },
    with: (overrides) => createEngine({ ...frozen, ...overrides }),
  };
}
