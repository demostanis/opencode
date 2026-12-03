import { describe, expect, test } from "bun:test"
import * as Goal from "../../../src/cli/cmd/tui/component/prompt/goal"

describe("goal slash command", () => {
  test("requires a complete command name", () => {
    expect(Goal.parse("/go")).toBeUndefined()
    expect(Goal.parse("/goals pause")).toBeUndefined()
    expect(Goal.parse("ask about /goal")).toBeUndefined()
  })

  test("recognizes bare status and exact control arguments", () => {
    expect(Goal.parse("/goal")).toEqual({ action: "status", args: "" })
    expect(Goal.parse("  /goal \t")).toEqual({ action: "status", args: "" })
    for (const action of ["pause", "resume", "clear"] as const) {
      expect(Goal.parse(`/goal\t${action} `)).toEqual({ action, args: action })
    }
  })

  test("preserves multiline objectives and only reserves whole arguments", () => {
    expect(Goal.parse("/goal\nclear the queue\nwithout dropping any jobs")).toEqual({
      action: "start",
      args: "clear the queue\nwithout dropping any jobs",
    })
    expect(Goal.parse("/goal p")).toEqual({ action: "start", args: "p" })
  })

  test("completes action prefixes without suggesting actions inside objectives", () => {
    expect(Goal.complete("/goal ").map((item) => item.value)).toEqual(["pause", "resume", "clear"])
    expect(Goal.complete("/goal re").map((item) => item.value)).toEqual(["resume"])
    expect(Goal.complete("/goal summarize")).toEqual([])
    expect(Goal.complete("/goal clear the backlog")).toEqual([])
    expect(Goal.complete("/goal")).toEqual([])
  })

  test("reports success only when the goal actually changed", () => {
    expect(Goal.feedback("pause", true)).toEqual({ variant: "success", message: "Goal paused" })
    expect(Goal.feedback("clear", true)).toEqual({ variant: "success", message: "Goal cleared" })
    expect(Goal.feedback("pause", false)).toEqual({ variant: "info", message: "No goal was paused." })
    expect(Goal.feedback("clear", false)).toEqual({ variant: "info", message: "No goal was cleared." })
  })

  test("displays status and objective or explains that no goal is set", () => {
    expect(Goal.status({ status: "paused", objective: "Clear the backlog", revision: "1" })).toBe(
      "Status: paused\n\nClear the backlog",
    )
    expect(Goal.status(null)).toContain("No goal is set")
  })

  test("extracts useful error details from SDK and network failures", () => {
    expect(Goal.error({ name: "NotFoundError", data: { message: "Session not found" } })).toBe("Session not found")
    expect(Goal.error(new Error("Connection refused"))).toBe("Connection refused")
    expect(Goal.error({ data: {}, errors: [{ message: "Invalid session ID" }] })).toBe("Invalid session ID")
    expect(Goal.error("Service unavailable")).toBe("Service unavailable")
    expect(Goal.error({ message: " " })).toBeUndefined()
  })
})
