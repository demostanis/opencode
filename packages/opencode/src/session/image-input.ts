import type { ModelMessage } from "ai"
import { imageError } from "@/util/image"

export async function imageInput(messages: ModelMessage[]): Promise<ModelMessage[]> {
  const result: ModelMessage[] = []
  for (const msg of messages) {
    if (msg.role === "user" && Array.isArray(msg.content)) {
      const content: typeof msg.content = []
      for (const part of msg.content) {
        if (part.type === "text" || (part.type === "file" && !part.mediaType.startsWith("image/"))) {
          content.push(part)
          continue
        }
        const data = part.type === "image" ? part.image : part.data
        const remote = (data instanceof URL || typeof data === "string") && /^https?:\/\//i.test(String(data))
        const error = remote ? undefined : await imageError(part.mediaType, data)
        content.push(error ? { type: "text", text: `[Image omitted: ${error}]` } : part)
      }
      result.push({ ...msg, content })
      continue
    }
    if (msg.role === "tool") {
      const content: typeof msg.content = []
      for (const part of msg.content) {
        if (part.output.type !== "content") {
          content.push(part)
          continue
        }
        const value: typeof part.output.value = []
        for (const item of part.output.value) {
          const error =
            item.type === "media" && item.mediaType.startsWith("image/")
              ? await imageError(item.mediaType, item.data)
              : undefined
          value.push(error ? { type: "text", text: `[Image omitted: ${error}]` } : item)
        }
        content.push({ ...part, output: { ...part.output, value } })
      }
      result.push({ ...msg, content })
      continue
    }
    result.push(msg)
  }
  return result
}
