import { expect, test } from "bun:test"
import { imageInput } from "../../src/session/image-input"
import { imageError } from "../../src/util/image"
import { generateText, type ModelMessage } from "ai"
import { createOpenAI } from "@ai-sdk/openai"

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
const partial = png.slice(0, 60)

test("omit only the broken image when replaying a saved read result or user attachment", async () => {
  const text = { type: "text" as const, text: "Screenshot" }
  const media = { type: "media" as const, mediaType: "image/png", data: png }
  const file = { type: "file" as const, mediaType: media.mediaType, data: `data:image/png;base64,${png}` }
  const prompt: ModelMessage[] = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "read",
          toolCallId: "read-1",
          output: { type: "content", value: [text, { ...media, data: partial }, media] },
        },
      ],
    },
    { role: "user", content: [text, { ...file, data: `data:image/png;base64,${partial}` }, file] },
  ]
  const before = structuredClone(prompt)
  const omitted = { type: "text" as const, text: "[Image omitted: Incomplete PNG.]" }
  expect(await imageInput(prompt)).toEqual([
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "read",
          toolCallId: "read-1",
          output: { type: "content", value: [text, omitted, media] },
        },
      ],
    },
    { role: "user", content: [text, omitted, file] },
  ])
  expect(prompt).toEqual(before)
})

test("the OpenAI request body never contains rejected tool or user image bytes", async () => {
  let body = ""
  const client = createOpenAI({
    apiKey: "test",
    fetch: Object.assign(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        body = String(init?.body)
        return Response.json({ id: "resp_test", created_at: 1, model: "test", output: [], usage: { input_tokens: 0, output_tokens: 0 } })
      },
      { preconnect: fetch.preconnect },
    ),
  })
  const bad = Buffer.from("not a screenshot").toString("base64")
  await generateText({
    model: client.responses("test"),
    maxRetries: 0,
    messages: await imageInput([
      { role: "assistant", content: [{ type: "tool-call", toolName: "read", toolCallId: "read-1", input: {} }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "read",
            toolCallId: "read-1",
            output: { type: "content", value: [{ type: "media", mediaType: "image/png", data: bad }] },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", data: `data:image/png;base64,${bad}` },
          { type: "image", image: `data:image/png;base64,${png}` },
        ],
      },
    ]),
  })
  expect(body).not.toContain(bad)
  expect(body.match(/Image omitted:/g)).toHaveLength(2)
  expect(body).toContain(png)
})

test("validate content, not just extension, header or nonempty base64", async () => {
  for (const data of ["", "!!!!", "Zm9v", `data:image/gif;base64,${png}`, partial]) {
    expect(await imageError("image/png", data)).toBeTruthy()
  }
  const broken = Buffer.from(png, "base64")
  broken.fill(0, 41, 51) // damage the compressed pixels but keep the PNG header and trailer
  expect(await imageError("image/png", broken)).toBeTruthy()
  expect(await imageError("image/jpeg", Buffer.from(png, "base64"))).toBeTruthy()
  expect(await imageError("image/png", Buffer.from(png, "base64"))).toBeUndefined()
  expect(await imageError("image/gif", "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")).toBeUndefined()
})
