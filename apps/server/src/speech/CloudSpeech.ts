import {
  CloudSpeechApiKey,
  CloudSpeechError,
  CloudSpeechModel,
  CloudSpeechModelId,
  SettingsSecretValue,
  isSecretReference,
  type SecretReference,
  type ServerSettingsError,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
  EnvironmentSpeechTranscriptionResult,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import {
  applySpeechAliases,
  makeSpeechTextCorrector,
  normalizeSpeechCustomWords,
  speechRecognitionWords,
} from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";

const endpoints = {
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "gpt-transcribe" },
  xai: { url: "https://api.x.ai/v1/stt", model: "grok-voice-transcribe-2.0" },
  openrouter: { url: "https://openrouter.ai/api/v1/audio/transcriptions" },
  // The alias follows Google's current Flash-Lite, so retired versions don't break dictation.
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent",
  },
};
const OPENROUTER_CATALOG_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true";
const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);
const OpenRouterCatalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) })),
});
const GeminiResponse = Schema.Struct({
  candidates: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        content: Schema.optionalKey(
          Schema.Struct({
            parts: Schema.optionalKey(
              Schema.Array(
                Schema.Struct({
                  text: Schema.optionalKey(Schema.String),
                  thought: Schema.optionalKey(Schema.Boolean),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  ),
});

function wave(samples: Float32Array) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const tag = (at: number, value: string) =>
    new Uint8Array(buffer, at, 4).set(new TextEncoder().encode(value));
  tag(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, buffer.byteLength - 44, true);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index]!;
    view.setInt16(44 + index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return buffer;
}

function audioBody(
  provider: "openai" | "xai",
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model", endpoints[provider].model);
  if (language !== "auto") form.set(provider === "openai" ? "languages[]" : "language", language);
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  )) {
    if (provider === "openai" && /[<>\r\n]/.test(term)) continue;
    form.append(provider === "openai" ? "keywords[]" : "keyterm", term);
  }
  if (provider === "xai") {
    if (language !== "auto") form.set("format", "true");
    form.set(
      "filler_words",
      String(!options.speechRemoveFillerWords || Boolean(options.speechCorrectionWord)),
    );
    if (!options.speechSilenceFiltering) form.set("vad_threshold", "0");
  }
  // xAI ignores options that follow the file part.
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function openRouterBody(model: string, audio: ArrayBuffer, language: string) {
  return HttpClientRequest.bodyJsonUnsafe({
    model,
    input_audio: { data: Buffer.from(audio).toString("base64"), format: "wav" },
    ...(language !== "auto" ? { language } : {}),
    provider: { zdr: true },
  });
}

/** Gemini has no transcription endpoint, so a generation request carries the audio and instructions. */
function geminiBody(audio: ArrayBuffer, language: string, options: SpeechTranscriptionOptions) {
  const words = speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  );
  const cue = options.speechCorrectionWord?.trim();
  const instructions = [
    "You transcribe dictation recordings.",
    "Write the speech in the language and script it was spoken, with normal punctuation.",
    language === "zh"
      ? "The speaker uses Chinese; write Simplified Chinese with Chinese punctuation and no spaces between Chinese characters, but keep the spaces between words in other scripts."
      : "",
    language !== "auto" && language !== "zh" ? `The speaker uses the language "${language}".` : "",
    words.length
      ? `Spell these terms exactly as written when you hear them: ${words.join(", ")}.`
      : "",
    // The shared filler filter only knows Latin and Cyrillic fillers, so Gemini drops the rest itself.
    options.speechRemoveFillerWords
      ? "Leave out filler words and hesitation sounds such as 嗯, 呃, 啊, 额, um or uh, and 那个 or 就是 when used only as a pause. Keep every other word exactly as spoken."
      : "Write it verbatim, including filler words and hesitation sounds.",
    options.speechRemoveFillerWords && cue
      ? `Always keep the phrase "${cue}" when it is spoken.`
      : "",
    // Asked for plain text, Flash-Lite fills silence with the vocabulary; an explicit verdict stops that.
    "Set speech to false when the recording has no clear human speech (silence, noise, breathing or clicks), and then leave transcript empty.",
  ].filter(Boolean);
  return HttpClientRequest.bodyJsonUnsafe({
    systemInstruction: { parts: [{ text: instructions.join(" ") }] },
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: "audio/wav", data: Buffer.from(audio).toString("base64") } },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: { speech: { type: "BOOLEAN" }, transcript: { type: "STRING" } },
        required: ["speech", "transcript"],
        propertyOrdering: ["speech", "transcript"],
      },
    },
  });
}

const GeminiTranscript = Schema.fromJsonString(
  Schema.Struct({ speech: Schema.Boolean, transcript: Schema.String }),
);
const decodeGeminiTranscript = Schema.decodeUnknownOption(GeminiTranscript);

/** Reads Gemini's structured reply; a reply that isn't the requested JSON is taken as plain text. */
function geminiTranscript(reply: string) {
  const parsed = decodeGeminiTranscript(reply);
  if (Option.isNone(parsed)) return reply;
  return parsed.value.speech ? parsed.value.transcript : "";
}

/** Whether any 20 ms frame rises above -40 dBFS, which dictation always does and room tone rarely does. */
function hasAudibleSound(samples: Float32Array) {
  const frame = 320;
  for (let start = 0; start < samples.length; start += frame) {
    const end = Math.min(start + frame, samples.length);
    let energy = 0;
    for (let index = start; index < end; index++) energy += samples[index]! ** 2;
    if (energy / (end - start) > 0.01 ** 2) return true;
  }
  return false;
}

const geminiText = HttpClientResponse.schemaBodyJson(GeminiResponse);

export class CloudSpeech extends Context.Service<
  CloudSpeech,
  {
    readonly configured: Effect.Effect<CloudSpeechKeys, ServerSettingsError>;
    /** OpenRouter's public transcription catalog, cached briefly on this server. */
    readonly models: Effect.Effect<ReadonlyArray<CloudSpeechModel>, CloudSpeechError>;
    readonly setKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly transcribe: (
      provider: CloudSpeechProvider,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      model?: string | undefined,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
  }
>()("t3/speech/CloudSpeech") {}

export const layer = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;
    const credentials = settings.getSettings.pipe(
      Effect.map((value) => value.cloudSpeechCredentials),
    );
    const configured = credentials.pipe(
      Effect.map(({ openai, xai, openrouter, gemini }) => ({
        openai: Boolean(openai),
        xai: Boolean(xai),
        openrouter: Boolean(openrouter),
        gemini: Boolean(gemini),
      })),
    );
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        // Gemini sends its key in a header Effect doesn't redact from traces by default.
        Effect.provideService(Headers.CurrentRedactedNames, [
          "authorization",
          "cookie",
          "set-cookie",
          "x-api-key",
          "x-goog-api-key",
        ]),
      );
    const fetchCatalog = Effect.fn("CloudSpeech.catalog")(function* () {
      const unavailable = () =>
        new CloudSpeechError({ provider: "openrouter", reason: "unavailable" });
      const response = yield* execute(HttpClientRequest.get(OPENROUTER_CATALOG_URL)).pipe(
        Effect.mapError(unavailable),
      );
      if (response.status < 200 || response.status >= 300) return yield* unavailable();
      const { data } = yield* HttpClientResponse.schemaBodyJson(OpenRouterCatalog)(response).pipe(
        Effect.mapError(unavailable),
      );
      return data.flatMap(({ id, name }) =>
        isModelId(id) ? [{ id, name: name?.trim() || id }] : [],
      );
    });
    // The catalog is public, so the cache holds no credential or consent state.
    const models = yield* Effect.cachedWithTTL(
      fetchCatalog().pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(new CloudSpeechError({ provider: "openrouter", reason: "unavailable" })),
        }),
      ),
      (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
    );
    const setKey = Effect.fn("CloudSpeech.setKey")(function* (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) {
      yield* settings.updateSettings({
        cloudSpeechCredentials: {
          [provider]: Redacted.isRedacted(key) ? Redacted.value(key) : (key ?? ""),
        },
      });
    });
    const transcribe = Effect.fn("CloudSpeech.transcribe")(
      function* (
        provider: CloudSpeechProvider,
        pcm: Uint8Array,
        options: SpeechTranscriptionOptions,
        model?: string,
      ) {
        const source = (yield* credentials)[provider];
        if (!source) return yield* new CloudSpeechError({ provider, reason: "missing-key" });
        if (provider === "openrouter" && (!model || !isModelId(model)))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        const samples = yield* Effect.try({
          try: () => decodeSpeechPcm(pcm),
          catch: () =>
            new SpeechInvalidAudioError({
              byteLength: pcm.byteLength,
              message: "Invalid PCM audio.",
            }),
        });
        // Flash-Lite invents text for silent clips, so those never leave the machine.
        if (provider === "gemini" && options.speechSilenceFiltering && !hasAudibleSound(samples))
          return "";
        const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
        if (provider === "openrouter" && !(yield* models).some((entry) => entry.id === model))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        // A vault that locked since the last recording must not authorize a new upload.
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        const unreadable = () => new CloudSpeechError({ provider, reason: "unreadable-key" });
        const key = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.mapError(unreadable),
        );
        if (!isApiKey(key)) return yield* unreadable();
        const audio = wave(samples);
        const request = HttpClientRequest.post(endpoints[provider].url).pipe(
          provider === "gemini"
            ? HttpClientRequest.setHeader("x-goog-api-key", key)
            : HttpClientRequest.bearerToken(Redacted.make(key)),
          provider === "openrouter"
            ? openRouterBody(model!, audio, language)
            : provider === "gemini"
              ? geminiBody(audio, language, options)
              : audioBody(provider, audio, language, options),
        );
        const unavailable = () => new CloudSpeechError({ provider, reason: "unavailable" });
        // A catalog fetch or vault lookup may have outlived the credential it started with.
        const current = (yield* credentials)[provider];
        if (!current || !sameCredential(source, current))
          return yield* new CloudSpeechError({
            provider,
            reason: current ? "key-changed" : "missing-key",
          });
        const response = yield* execute(request).pipe(Effect.mapError(unavailable));
        if (response.status < 200 || response.status >= 300)
          return yield* new CloudSpeechError({
            provider,
            reason:
              response.status === 429
                ? "rate-limit"
                : // Gemini answers a bad or restricted key with 400 rather than 401.
                  [401, 402, 403].includes(response.status) ||
                    (provider === "gemini" && response.status === 400)
                  ? "rejected-key"
                  : response.status === 404 && provider !== "openai" && provider !== "xai"
                    ? "model-unavailable"
                    : "unavailable",
          });
        const text =
          provider === "gemini"
            ? yield* geminiText(response).pipe(
                Effect.map(({ candidates }) =>
                  geminiTranscript(
                    (candidates?.[0]?.content?.parts ?? [])
                      .flatMap((part) => (part.thought || !part.text ? [] : [part.text]))
                      .join(""),
                  ),
                ),
                Effect.mapError(unavailable),
              )
            : (yield* HttpClientResponse.schemaBodyJson(EnvironmentSpeechTranscriptionResult)(
                response,
              ).pipe(Effect.mapError(unavailable))).text;
        const dictionary = normalizeSpeechCustomWords(options.speechCustomWords);
        // Gemini treats the vocabulary as a hint and still writes what it hears ("cloud code"),
        // so near misses get the same fuzzy correction as local models without vocabulary support.
        const corrected =
          provider === "gemini"
            ? makeSpeechTextCorrector(
                dictionary.map(({ term }) => term),
                dictionary,
              )(text)
            : applySpeechAliases(text, options.speechCustomWords);
        return (
          options.speechRemoveFillerWords
            ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
            : corrected
        ).trim();
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "2 minutes",
            orElse: () => Effect.fail(new CloudSpeechError({ provider, reason: "unavailable" })),
          }),
        ),
    );
    return CloudSpeech.of({ configured, models, setKey, transcribe });
  }),
);
