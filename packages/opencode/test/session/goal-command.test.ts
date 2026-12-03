import { expect, spyOn, test } from "bun:test"
import path from "node:path"
import { parseSSE } from "../../src/control-plane/sse"
import { Instance } from "../../src/project/instance"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Server } from "../../src/server/server"
import { Session } from "../../src/session"
import { SessionGoal } from "../../src/session/goal"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { MessageID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { tmpdir } from "../fixture/fixture"

const model = { providerID: ProviderID.make("goal-test"), modelID: ModelID.make("test") }
const objective = "Write a progress report."

type Body = {
  messages: { role: string; content: unknown; tool_call_id?: string }[]
  tools?: { function: { name: string } }[]
}

function reply(delta: Record<string, unknown> = {}, finish = "stop") {
  const chunks = [
    { id: "reply", choices: [{ index: 0, delta: { role: "assistant", ...delta } }] },
    { id: "reply", choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ]
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  })
}

function tool(name: string, input: Record<string, unknown>, finish = "tool_calls") {
  return reply(
    {
      tool_calls: [
        { index: 0, id: crypto.randomUUID(), type: "function", function: { name, arguments: JSON.stringify(input) } },
      ],
    },
    finish,
  )
}

function phases(requests: Body[]) {
  return requests.map((request) => {
    expect(request.tools?.map((tool) => tool.function.name) ?? []).not.toContain("goal_finish")
    return request.tools?.length ? "worker" : "tool-free"
  })
}

function review(
  result: { reason: string } & (
    | { verdict: "done" | "paused" | "blocked" }
    | { verdict: "continue"; next_step: string }
  ),
) {
  return reply({ content: JSON.stringify(result) })
}

async function setup(
  fn: (ctx: {
    id: Session.Info["id"]
    requests: Body[]
    replies: (() => Response | Promise<Response>)[]
    goal: (args: string) => ReturnType<typeof SessionPrompt.command>
  }) => Promise<void>,
) {
  const requests: Body[] = []
  const replies: (() => Response | Promise<Response>)[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const request: Body = await req.json()
      const next = replies[requests.push(request) - 1]
      if (!next) return new Response("Unexpected model request", { status: 400 })
      return next()
    },
  })
  await using tmp = await tmpdir({
    git: true,
    config: {
      model: "goal-test/test",
      enabled_providers: ["goal-test"],
      compaction: { auto: false, prune: false },
      snapshot: false,
      lsp: false,
      permission: { "*": "allow" },
      provider: {
        "goal-test": {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: `${server.url.origin}/v1`, apiKey: "test" },
          models: { test: { name: "Test", limit: { context: 128000, output: 1000 } } },
        },
      },
    },
  })
  await Instance.provide({
    directory: tmp.path,
    async fn() {
      const { id } = await Session.create({ title: "Goal command integration" })
      try {
        await fn({
          id,
          requests,
          replies,
          goal: (args) =>
            SessionPrompt.command({
              sessionID: id,
              command: "goal",
              arguments: args,
              agent: "build",
              model: "goal-test/test",
            }),
        })
      } finally {
        await Session.remove(id)
      }
    },
  })
}

test("rejected goal commands preserve the objective and redo history", () =>
  setup(async ({ id, requests, goal }) => {
    const msg = await SessionPrompt.prompt({
      sessionID: id,
      model,
      noReply: true,
      parts: [{ type: "text", text: "Keep me" }],
    })
    await Session.setRevert({ sessionID: id, revert: { messageID: msg.info.id } })
    await expect(goal("resume")).rejects.toThrow("No paused goal")
    await expect(
      SessionPrompt.command({
        sessionID: id,
        command: "goal",
        arguments: objective,
        parts: [{ type: "file", mime: "text/plain", url: "file:///not-a-goal-attachment" }],
      }),
    ).rejects.toThrow("text only")
    expect(await SessionGoal.get(id)).toBeUndefined()
    expect((await Session.get(id)).revert?.messageID).toBe(msg.info.id)
    expect(await Session.messages({ sessionID: id })).toHaveLength(1)
    expect(requests).toHaveLength(0)
  }))

test("starts an idle goal with a literal objective and completes only after review", () =>
  setup(async ({ id, requests, replies, goal }) => {
    await Bun.write(path.join(Instance.directory, "literal.txt"), "Referenced file")
    const text = 'Keep  the "quotes", $1 and @literal.txt\nDo not expand !`printf expanded`'
    const reason = "The objective is done."
    replies.push(
      () => reply({ content: "The worker is finished." }),
      async () => {
        expect(await SessionGoal.get(id)).toMatchObject({ objective: text, status: "active" })
        return review({ verdict: "done", reason })
      },
    )

    expect(SessionStatus.get(id).type).toBe("idle")
    await goal(text)

    expect(phases(requests)).toEqual(["worker", "tool-free"])
    expect(JSON.stringify(requests[0].messages)).toContain(JSON.stringify(text).slice(1, -1))
    const messages = await Session.messages({ sessionID: id })
    expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "file")).toEqual([])
    expect(await SessionGoal.get(id)).toMatchObject({ objective: text, status: "complete" })
    expect(SessionStatus.get(id).type).toBe("idle")
  }))

test("streams live goal phases and retains each worker phase through retries", () =>
  setup(async ({ id, replies, goal }) => {
    const app = Server.createApp({ sync: false })
    const headers = { "x-opencode-directory": Instance.directory }
    const stop = new AbortController()
    const stream = await app.request("/event", { headers, signal: stop.signal })
    expect(stream.status).toBe(200)
    const seen: string[] = []
    const idle = Promise.withResolvers<void>()
    const reading = parseSSE(stream.body!, stop.signal, (value) => {
      const event = value as { type: string; properties: unknown }
      if (event.type !== SessionStatus.Event.Status.type) return
      const parsed = SessionStatus.Event.Status.properties.parse(event.properties)
      if (parsed.sessionID !== id) return
      const status = parsed.status
      const phase =
        status.type === "busy"
          ? (status.goal ?? "busy")
          : status.type === "retry"
            ? `retry:${status.goal}`
            : status.type
      if (phase !== seen.at(-1)) seen.push(phase)
      if (phase === "idle") idle.resolve()
    })
    const snapshot = async () => (await (await app.request("/session/status", { headers })).json())[id]
    const worker = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const retry = () =>
      new Response('{"error":{"message":"Rate limited"}}', { status: 429, headers: { "retry-after-ms": "25" } })
    replies.push(
      async () => {
        worker.resolve()
        await proceed.promise
        return retry()
      },
      () => reply({ content: "First draft." }),
      () => review({ verdict: "continue", reason: "The draft needs evidence.", next_step: "Add evidence." }),
      retry,
      () => reply({ content: "Evidence added." }),
      async () => {
        started.resolve()
        await release.promise
        return review({ verdict: "done", reason: "Verified." })
      },
    )
    const job = goal(objective)
    try {
      await Promise.race([worker.promise, job])
      expect(await snapshot()).toEqual({ type: "busy", goal: "running" })
      proceed.resolve()
      await Promise.race([
        started.promise,
        job.then(() => {
          throw new Error("Goal ended before the final review")
        }),
      ])
      expect(await snapshot()).toEqual({ type: "busy", goal: "reviewing" })
      release.resolve()
      await job
      await idle.promise
      expect(await snapshot()).toBeUndefined()
      expect(seen).toEqual([
        "running",
        "retry:running",
        "running",
        "reviewing",
        "pursuing",
        "retry:pursuing",
        "pursuing",
        "reviewing",
        "busy",
        "idle",
      ])
    } finally {
      proceed.resolve()
      release.resolve()
      stop.abort()
      await reading
      await job
    }
  }))

test.each(["paused", "blocked"] as const)(
  "stops on a %s review and resumes the same objective only on command",
  (verdict) =>
    setup(async ({ id, requests, replies, goal }) => {
      const reason = "Blocked on an input only the user can provide."
      const done = "The missing input is now available."
      replies.push(
        () => reply({ content: "I need more input." }),
        () => review({ verdict, reason }),
        () => reply({ content: "An answer unrelated to the goal." }),
        () => reply({ content: "I incorporated the missing input." }),
        () => review({ verdict: "done", reason: done }),
      )

      await goal(objective)
      expect(phases(requests)).toEqual(["worker", "tool-free"])
      const paused = await SessionGoal.get(id)
      expect(paused).toMatchObject({ objective, status: "paused" })
      expect(SessionStatus.get(id).type).toBe("idle")

      await SessionPrompt.prompt({
        sessionID: id,
        agent: "build",
        model,
        parts: [{ type: "text", text: "Answer an unrelated question." }],
      })
      expect(phases(requests)).toEqual(["worker", "tool-free", "worker"])
      expect(await SessionGoal.get(id)).toEqual(paused)

      await goal("resume")
      expect(phases(requests)).toEqual(["worker", "tool-free", "worker", "worker", "tool-free"])
      expect(JSON.stringify(requests[3].messages)).toContain(objective)
      expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "complete" })
      expect(SessionStatus.get(id).type).toBe("idle")
    }),
)

test("rejects a worker's completion claim, passes the next step back, and reviews real tool output", () =>
  setup(async ({ id, requests, replies, goal }) => {
    const file = path.join(Instance.directory, "report.txt")
    const claim = JSON.stringify({ verdict: "done", reason: "The worker claims the report is ready." })
    const next = "Read report.txt to verify the report's contents."
    const evidence = `Report evidence: ${crypto.randomUUID()}`
    await Bun.write(file, evidence)
    replies.push(
      () => reply({ content: claim }),
      async () => {
        expect(await SessionGoal.get(id)).toMatchObject({ status: "active" })
        return review({ verdict: "continue", reason: "The worker gave no evidence.", next_step: next })
      },
      async () => {
        expect(await SessionGoal.get(id)).toMatchObject({ status: "active" })
        return tool("read", { filePath: file })
      },
      () => reply({ content: "I checked the report." }),
      async () => {
        expect(await SessionGoal.get(id)).toMatchObject({ status: "active" })
        return review({ verdict: "done", reason: "The report was verified." })
      },
    )

    await goal(objective)

    expect(phases(requests)).toEqual(["worker", "tool-free", "worker", "worker", "tool-free"])
    expect(JSON.stringify(requests[1].messages)).toContain("The worker claims the report is ready.")
    expect(JSON.stringify(requests[2].messages)).toContain(next)
    expect(JSON.stringify(requests[2].messages)).not.toContain(evidence)
    expect(JSON.stringify(requests[4].messages)).toContain("I checked the report.")
    expect(JSON.stringify(requests[4].messages)).toContain(evidence)
    const messages = await Session.messages({ sessionID: id })
    expect(messages.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({ type: "tool", tool: "read", state: expect.objectContaining({ status: "completed" }) }),
    )
    expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "complete" })
    expect(SessionStatus.get(id).type).toBe("idle")
  }))

test("an input still being prepared when review returns takes precedence over a continuation", () =>
  setup(async ({ id, requests, replies, goal }) => {
    const reviewing = Promise.withResolvers<void>()
    const reviewed = Promise.withResolvers<void>()
    const preparing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const worker = Promise.withResolvers<void>()
    const answered = Promise.withResolvers<void>()
    const question = "Stop the report and answer my question instead."
    const cleanup = SessionRevert.cleanup
    let gate = false
    const spy = spyOn(SessionRevert, "cleanup").mockImplementation(async (session) => {
      if (gate && session.id === id) {
        preparing.resolve()
        await release.promise
      }
      await cleanup(session)
    })

    replies.push(
      () => reply({ content: "The report is not ready." }),
      async () => {
        reviewing.resolve()
        await reviewed.promise
        return review({ verdict: "continue", reason: "The report needs work.", next_step: "Write another draft." })
      },
      async () => {
        worker.resolve()
        await answered.promise
        return reply({ content: "Here is the answer." })
      },
    )

    const running = goal(objective)
    try {
      await Promise.race([
        reviewing.promise,
        running.then(() => {
          throw new Error("Goal ended before review started")
        }),
      ])
      expect(SessionStatus.get(id)).toEqual({ type: "busy", goal: "reviewing" })
      gate = true
      const messageID = MessageID.ascending()
      const input = SessionPrompt.prompt({
        sessionID: id,
        messageID,
        agent: "build",
        model,
        noReply: true,
        parts: [{ type: "text", text: question }],
      })
      await Promise.race([preparing.promise, input])
      reviewed.resolve()
      await Promise.race([Bun.sleep(200), worker.promise])
      release.resolve()
      await input
      await Promise.race([worker.promise, running])
      expect(SessionStatus.get(id)).toEqual({ type: "busy" })
      answered.resolve()
      await running

      expect(phases(requests)).toEqual(["worker", "tool-free", "worker"])
      expect(JSON.stringify(requests[2].messages)).toContain(question)
      const messages = await Session.messages({ sessionID: id })
      expect(messages.map((msg) => msg.info.role)).toEqual(["user", "assistant", "user", "assistant"])
      expect(messages[2].info.id).toBe(messageID)
      expect(messages[3].info).toMatchObject({ parentID: messageID })
      expect(await SessionGoal.get(id)).toMatchObject({ status: "paused" })
    } finally {
      reviewed.resolve()
      release.resolve()
      answered.resolve()
      spy.mockRestore()
      await running
    }
  }))

test("pauses after three consecutive worker turns without tools even when review reasons change", () =>
  setup(async ({ id, requests, replies, goal }) => {
    for (const step of [1, 2, 3]) {
      replies.push(
        () => reply({ content: `Worker text only, attempt ${step}.` }),
        () => review({ verdict: "continue", reason: `Missing section ${step}.`, next_step: `Write section ${step}.` }),
      )
    }

    await goal(objective)

    expect(phases(requests)).toEqual(["worker", "tool-free", "worker", "tool-free", "worker", "tool-free"])
    expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "paused" })
    expect(SessionStatus.get(id).type).toBe("idle")
  }))

test("pauses after three consecutive continue reviews with the same reason despite tool activity", () =>
  setup(async ({ id, requests, replies, goal }) => {
    const file = path.join(Instance.directory, "report.txt")
    for (const step of [1, 2, 3]) {
      replies.push(
        () => tool("write", { filePath: file, content: `Draft ${step}` }, "stop"),
        () =>
          review({ verdict: "continue", reason: "The conclusion is still missing.", next_step: `Try draft ${step}.` }),
      )
    }

    await goal(objective)

    expect(phases(requests)).toEqual(["worker", "tool-free", "worker", "tool-free", "worker", "tool-free"])
    expect(await Bun.file(file).text()).toBe("Draft 3")
    expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "paused" })
    expect(SessionStatus.get(id).type).toBe("idle")
  }))

test("resets both stall counters when tools run and the review reason changes", () =>
  setup(async ({ id, requests, replies, goal }) => {
    const file = path.join(Instance.directory, "report.txt")
    for (const step of [1, 2, 3, 4, 5, 6]) {
      replies.push(
        () =>
          step % 3 === 0
            ? tool("write", { filePath: file, content: `Draft ${step}` }, "stop")
            : reply({ content: `Thinking about draft ${step}.` }),
        () =>
          step === 6
            ? review({ verdict: "done", reason: "The final draft is complete." })
            : review({
                verdict: "continue",
                reason: step === 3 ? "The draft needs a revision." : "The needed draft is not written yet.",
                next_step: `Work on draft ${step + 1}.`,
              }),
      )
    }

    await goal(objective)

    expect(phases(requests)).toEqual(Array.from({ length: 6 }, () => ["worker", "tool-free"] as const).flat())
    expect(await Bun.file(file).text()).toBe("Draft 6")
    expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "complete" })
  }))

test.each([
  ["malformed JSON", () => reply({ content: '{"verdict":"done","reason":' })],
  ["unknown verdict", () => reply({ content: JSON.stringify({ verdict: "complete", reason: "Looks good." }) })],
  ["missing reason", () => reply({ content: '{"verdict":"done"}' })],
  ["missing next step", () => reply({ content: '{"verdict":"continue","reason":"Needs work."}' })],
  ["provider error", () => new Response("Reviewer unavailable", { status: 400 })],
] as const)("cannot complete the goal on %s from the reviewer", (_, invalid) =>
  setup(async ({ id, requests, replies, goal }) => {
    replies.push(() => reply({ content: "The worker claims the goal is complete." }), invalid, invalid)

    await goal(objective)

    const actual = phases(requests)
    expect(actual[0]).toBe("worker")
    expect(actual.slice(1)).toEqual(Array.from({ length: actual.length - 1 }, () => "tool-free"))
    expect(actual.length).toBeGreaterThanOrEqual(2)
    expect(actual.length).toBeLessThanOrEqual(3)
    expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "paused" })
    expect(SessionStatus.get(id).type).toBe("idle")
  }),
)

test("keeps the active goal on the synthetic continuation after compaction", () =>
  setup(async ({ id, requests, replies, goal }) => {
    const reason = "The report is ready."
    const summary = "Continue the work in progress."
    const read = path.join(Instance.directory, "report.txt")
    await Bun.write(read, "Draft report")
    const seen: ReturnType<typeof SessionStatus.get>[] = []
    const observe = (response: () => Response) =>
      Instance.bind(() => {
        seen.push(SessionStatus.get(id))
        return response()
      })
    replies.push(
      observe(() => tool("compact", {})),
      observe(() => reply({ content: summary })),
      observe(() => tool("read", { filePath: read })),
      () => reply({ content: "Verified the draft." }),
      () => review({ verdict: "done", reason }),
    )

    await goal(objective)

    expect(seen).toEqual(Array(3).fill({ type: "busy", goal: "running" }))
    expect(phases(requests)).toEqual(["worker", "tool-free", "worker", "worker", "tool-free"])
    for (const request of requests.slice(2, 4)) {
      expect(JSON.stringify(request.messages)).toContain(summary)
      expect(JSON.stringify(request.messages)).toContain(objective)
    }
    expect(JSON.stringify(requests[4].messages)).toContain(objective)
    expect(JSON.stringify(requests[4].messages)).toContain("Draft report")
    const messages = await Session.messages({ sessionID: id })
    const continuation = messages.find((msg) => msg.parts.some((part) => part.type === "text" && part.synthetic))
    expect(continuation?.info.id).not.toBe(messages[0].info.id)
    const worker = messages.find((msg) =>
      msg.parts.some((part) => part.type === "text" && part.text === "Verified the draft."),
    )
    expect(worker?.info).toMatchObject({ parentID: continuation!.info.id })
    expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "complete" })
    expect(SessionStatus.get(id).type).toBe("idle")
  }))

test.each([true, false])(
  "pauses the goal before replying to a prompt queued during compaction (deferred=%s)",
  (deferred) =>
    setup(async ({ id, requests, replies, goal }) => {
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const request = Promise.withResolvers<void>()
      const answer = Promise.withResolvers<void>()
      const question = "Answer this unrelated question."
      replies.push(
        () => tool("compact", {}),
        async () => {
          started.resolve()
          await release.promise
          return reply({ content: "Compaction summary." })
        },
        async () => {
          request.resolve()
          await answer.promise
          return reply({ content: "Answered the unrelated question." })
        },
      )
      const running = goal(objective)
      try {
        await Promise.race([
          started.promise,
          running.then(() => {
            throw new Error("Goal ended before compaction started")
          }),
        ])
        await SessionPrompt.prompt({
          sessionID: id,
          agent: "build",
          model,
          deferred,
          noReply: true,
          parts: [{ type: "text", text: question }],
        })
        release.resolve()
        await Promise.race([
          request.promise,
          running.then(() => {
            throw new Error("Goal ended before the queued request started")
          }),
        ])
        expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "paused" })
        expect(phases(requests)).toEqual(["worker", "tool-free", "worker"])
        expect(JSON.stringify(requests[2].messages)).toContain(question)
        expect(JSON.stringify(requests[2].messages)).not.toContain(objective)
      } finally {
        release.resolve()
        answer.resolve()
        await running
      }
    }),
)

test(
  "completes after more than 32 productive worker and reviewer cycles",
  () =>
    setup(async ({ id, requests, replies, goal }) => {
      const file = path.join(Instance.directory, "report.txt")
      const total = 33
      for (let step = 1; step <= total; step++) {
        replies.push(
          () => tool("write", { filePath: file, content: `Report revision ${step}` }, "stop"),
          () =>
            step === total
              ? review({ verdict: "done", reason: "The final revision is ready." })
              : review({
                  verdict: "continue",
                  reason: `Revision ${step} saved.`,
                  next_step: `Write revision ${step + 1}.`,
                }),
        )
      }

      await goal(objective)

      expect(phases(requests)).toEqual(Array.from({ length: total }, () => ["worker", "tool-free"] as const).flat())
      expect(await Bun.file(file).text()).toBe(`Report revision ${total}`)
      expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "complete" })
    }),
  30_000,
)

test("user interrupt pauses the active goal without continuing it or driving unrelated turns", () =>
  setup(async ({ id, requests, replies, goal }) => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const other = await Session.create({ title: "Unrelated session" })
    replies.push(
      async () => {
        started.resolve()
        await release.promise
        return reply({ content: "This response should not continue the interrupted goal." })
      },
      () => reply({ content: "Only the unrelated question was answered." }),
    )
    const running = goal(objective).catch((err: unknown) => {
      if (!SessionPrompt.isCancelled(err, "user")) throw err
    })
    try {
      await Promise.race([
        started.promise,
        running.then(() => {
          throw new Error("Goal command ended before starting its model request")
        }),
      ])
      expect(SessionStatus.get(id)).toEqual({ type: "busy", goal: "running" })
      expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "active" })
      expect(await Session.messages({ sessionID: other.id })).toEqual([])

      await SessionPrompt.prompt({
        sessionID: other.id,
        agent: "build",
        model,
        parts: [{ type: "text", text: "Answer a question in the other session." }],
      })
      expect(phases(requests)).toEqual(["worker", "worker"])
      expect(JSON.stringify(requests[1].messages)).not.toContain(objective)
      const before = await Session.messages({ sessionID: other.id })
      expect(before.map((message) => message.info.role)).toEqual(["user", "assistant"])

      await SessionPrompt.cancel(id, "user")
      expect(SessionStatus.get(id)).toEqual({ type: "idle" })
      release.resolve()
      await running

      expect(await SessionGoal.get(id)).toMatchObject({ objective, status: "paused" })
      expect(SessionStatus.get(id).type).toBe("idle")
      expect(phases(requests)).toEqual(["worker", "worker"])
      expect(await SessionGoal.get(other.id)).toBeUndefined()
      expect(await Session.messages({ sessionID: other.id })).toEqual(before)
    } finally {
      release.resolve()
      await SessionPrompt.cancel(id)
      await running.catch(() => {})
      await Session.remove(other.id)
    }
  }))
