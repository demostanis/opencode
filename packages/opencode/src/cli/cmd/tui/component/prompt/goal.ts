import type { SessionGoalResponse } from "@opencode-ai/sdk/v2"

export const name = "goal"

const actions = [
  { value: "pause", description: "Pause the session goal" },
  { value: "resume", description: "Resume the session goal" },
  { value: "clear", description: "Clear the session goal" },
] as const

export function parse(text: string) {
  const input = text.trimStart()
  const match = /^\/goal(?=\s|$)/.exec(input)
  if (!match) return
  const args = input.slice(match[0].length).trim()
  if (!args) return { action: "status", args } as const
  const action = actions.find((item) => item.value === args)
  if (action) return { action: action.value, args }
  return { action: "start", args } as const
}

export function complete(text: string) {
  const match = /^\/goal[ \t]+([a-z]*)$/.exec(text)
  if (!match) return []
  return actions.filter((item) => item.value.startsWith(match[1]))
}

export function status(data: SessionGoalResponse) {
  if (data === null) return "No goal is set. Use /goal <objective> to start one."
  return `Status: ${data.status}\n\n${data.objective}`
}

export function feedback(action: "pause" | "clear", changed: boolean) {
  if (changed) return { variant: "success", message: action === "pause" ? "Goal paused" : "Goal cleared" } as const
  return { variant: "info", message: action === "pause" ? "No goal was paused." : "No goal was cleared." } as const
}

export function error(err: unknown) {
  function message(value: unknown) {
    const text = value && typeof value === "object" && "message" in value ? value.message : value
    return typeof text === "string" && text.trim() ? text.trim() : undefined
  }
  const data = err && typeof err === "object" && "data" in err ? err.data : undefined
  const issues = err && typeof err === "object" && "errors" in err && Array.isArray(err.errors) ? err.errors : []
  return message(data) ?? message(err) ?? issues.map(message).find(Boolean)
}
