import { Global } from "../global"
import { Log } from "../util/log"
import path from "path"
import z from "zod"
import { Installation } from "../installation"
import { Flag } from "../flag/flag"
import { lazy } from "@/util/lazy"
import { Filesystem } from "../util/filesystem"

// Try to import bundled snapshot (generated at build time)
// Falls back to undefined in dev mode when snapshot doesn't exist
/* @ts-ignore */

export namespace ModelsDev {
  const log = Log.create({ service: "models.dev" })
  const filepath = path.join(Global.Path.cache, "models.json")

  export const Model = z.object({
    id: z.string(),
    name: z.string(),
    family: z.string().optional(),
    release_date: z.string(),
    attachment: z.boolean(),
    reasoning: z.boolean(),
    temperature: z.boolean(),
    tool_call: z.boolean(),
    interleaved: z
      .union([
        z.literal(true),
        z
          .object({
            field: z.enum(["reasoning_content", "reasoning_details"]),
          })
          .strict(),
      ])
      .optional(),
    cost: z
      .object({
        input: z.number(),
        output: z.number(),
        cache_read: z.number().optional(),
        cache_write: z.number().optional(),
        context_over_200k: z
          .object({
            input: z.number(),
            output: z.number(),
            cache_read: z.number().optional(),
            cache_write: z.number().optional(),
          })
          .optional(),
      })
      .optional(),
    limit: z.object({
      context: z.number(),
      input: z.number().optional(),
      output: z.number(),
    }),
    modalities: z
      .object({
        input: z.array(z.enum(["text", "audio", "image", "video", "pdf"])),
        output: z.array(z.enum(["text", "audio", "image", "video", "pdf"])),
      })
      .optional(),
    experimental: z.boolean().optional(),
    status: z.enum(["alpha", "beta", "deprecated"]).optional(),
    options: z.record(z.string(), z.any()),
    headers: z.record(z.string(), z.string()).optional(),
    provider: z.object({ npm: z.string().optional(), api: z.string().optional() }).optional(),
    variants: z.record(z.string(), z.record(z.string(), z.any())).optional(),
  })
  export type Model = z.infer<typeof Model>

  export const Provider = z.object({
    api: z.string().optional(),
    name: z.string(),
    env: z.array(z.string()),
    id: z.string(),
    npm: z.string().optional(),
    models: z.record(z.string(), Model),
  })

  export type Provider = z.infer<typeof Provider>

  function url() {
    return Flag.OPENCODE_MODELS_URL || "https://models.dev"
  }

  export const Data = lazy(async () => {
    const result = await Filesystem.readJson(Flag.OPENCODE_MODELS_PATH ?? filepath).catch(() => {})
    if (result) return result
    // @ts-ignore
    const snapshot = await import("./models-snapshot")
      .then((m) => m.snapshot as Record<string, unknown>)
      .catch(() => undefined)
    if (snapshot) return snapshot
    if (Flag.OPENCODE_DISABLE_MODELS_FETCH) return {}
    const json = await fetch(`${url()}/api.json`).then((x) => x.text())
    return JSON.parse(json)
  })

  export async function get() {
    const result = (await Data()) as Record<string, Provider>
    result.abliteration = {
      id: "abliteration",
      name: "abliteration.ai",
      env: ["ABLITERATION_API_KEY"],
      npm: "@ai-sdk/openai-compatible",
      api: "https://api.abliteration.ai/v1",
      models: Object.fromEntries(
        [
          {
            id: "abliterated-model",
            name: "Abliterated Model",
            context: 262_144,
            output: 262_134,
            image: true,
            cost: { input: 1, output: 3, cache_read: 0.1 },
          },
          {
            id: "abliterated-model-large",
            name: "Abliterated Large",
            context: 1_000_000,
            output: 999_990,
            image: false,
            cost: { input: 3, output: 5, cache_read: 0.3 },
          },
          {
            id: "abliterated-model-large-v2",
            name: "Abliterated Large v2",
            context: 1_000_000,
            output: 999_990,
            image: false,
            cost: { input: 3, output: 5, cache_read: 0.3 },
          },
          {
            id: "abliterated-model-large-flash",
            name: "Abliterated Large Flash",
            context: 1_048_576,
            output: 262_144,
            image: true,
            cost: { input: 1, output: 2, cache_read: 0.1 },
          },
        ].map((entry) => [
          entry.id,
          {
            id: entry.id,
            name: entry.name,
            release_date: "",
            attachment: entry.image,
            reasoning: true,
            temperature: true,
            tool_call: true,
            modalities: { input: entry.image ? ["text", "image"] : ["text"], output: ["text"] },
            limit: { context: entry.context, output: entry.output },
            cost: entry.cost,
            options: {},
          },
        ]),
      ),
    }
    if (result.openai) {
      for (const entry of [
        {
          id: "gpt-6.3-astra",
          name: "GPT-6.3 Astra",
          date: "",
          family: "gpt-astra",
        },
        {
          id: "gpt-6.2-astra",
          name: "GPT-6.2 Astra",
          input: 8,
          output: 40,
          read: 0.4,
          date: "2026-11-17",
          family: "gpt-astra",
        },
        {
          id: "gpt-6.2-sol",
          name: "GPT-6.2 Sol",
          input: 2,
          output: 10,
          read: 0.1,
          date: "2026-11-17",
          family: "gpt-sol",
        },
        {
          id: "gpt-6-sol",
          name: "GPT-6 Sol",
          input: 2,
          output: 10,
          date: "2026-09-22",
          family: "gpt-sol",
        },
        {
          id: "gpt-6.1-sol",
          name: "GPT-6.1 Sol",
          input: 2,
          output: 10,
          date: "2026-09-29",
          family: "gpt-sol",
        },
        {
          id: "gpt-6-luna",
          name: "GPT-6 Luna",
          input: 0.1,
          output: 0.5,
          date: "2026-09-22",
          family: "gpt-luna",
        },
      ]) {
        result.openai.models[entry.id] ??= {
          id: entry.id,
          name: entry.name,
          family: entry.family,
          release_date: entry.date,
          attachment: true,
          reasoning: true,
          temperature: false,
          tool_call: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 1_050_000, input: 922_000, output: 128_000 },
          cost:
            entry.input === undefined
              ? undefined
              : {
                  input: entry.input,
                  output: entry.output,
                  cache_read: entry.read ?? entry.input / 10,
                  cache_write: entry.input * 1.25,
                },
          options: {},
        }
      }
    }
    return result
  }

  export async function refresh() {
    const result = await fetch(`${url()}/api.json`, {
      headers: {
        "User-Agent": Installation.USER_AGENT,
      },
      signal: AbortSignal.timeout(10 * 1000),
    }).catch((e) => {
      log.error("Failed to fetch models.dev", {
        error: e,
      })
    })
    if (result && result.ok) {
      await Filesystem.write(filepath, await result.text())
      ModelsDev.Data.reset()
    }
  }
}

if (!Flag.OPENCODE_DISABLE_MODELS_FETCH && !process.argv.includes("--get-yargs-completions")) {
  ModelsDev.refresh()
  setInterval(
    async () => {
      await ModelsDev.refresh()
    },
    60 * 1000 * 60,
  ).unref()
}
