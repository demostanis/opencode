import { expect, test } from "bun:test"
import { Bus } from "../../src/bus"
import type { Config } from "../../src/config/config"
import { Instance } from "../../src/project/instance"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Server } from "../../src/server/server"
import { Session } from "../../src/session"
import { SessionGoal } from "../../src/session/goal"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionStatus } from "../../src/session/status"
import { tmpdir } from "../fixture/fixture"

async function setup(
  fn: (
    request: (path?: string, method?: string) => Promise<Response>,
    id: Session.Info["id"],
    interrupt: () => Promise<Response>,
  ) => Promise<void>,
  config?: Config.Info,
) {
  await using tmp = await tmpdir({ config })
  const app = Server.createApp({ sync: false })
  await Instance.provide({
    directory: tmp.path,
    async fn() {
      const { id } = await Session.create({ title: "Goal route test" })
      const request = async (path: string, method: string) =>
        app.request(`/session/${id}${path}`, { method, headers: { "x-opencode-directory": tmp.path } })
      try {
        await fn(
          (path = "", method = "GET") => request(`/goal${path}`, method),
          id,
          () => request("/abort", "POST"),
        )
      } finally {
        await Session.remove(id)
      }
    },
  })
}

test("goal routes reject invalid and missing sessions", async () => {
  await using tmp = await tmpdir()
  const app = Server.createApp({ sync: false })
  for (const [method, suffix] of [
    ["GET", ""],
    ["POST", "/pause"],
    ["DELETE", ""],
  ]) {
    for (const [id, status] of [
      ["invalid", 400],
      ["ses_missing", 404],
    ] as const) {
      const res = await app.request(`/session/${id}/goal${suffix}`, {
        method,
        headers: { "x-opencode-directory": tmp.path },
      })
      expect(res.status).toBe(status)
    }
  }
})

test.each(["pause", "clear"] as const)("%s mutates an active goal without interrupting an unrelated shell", (action) =>
  setup(async (request, id) => {
    const goal = await SessionGoal.set(id, "Keep\nformatting")
    const res = await request()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(goal)

    await work(id, async (cancelled) => {
      const change = () => (action === "pause" ? request("/pause", "POST") : request("", "DELETE"))
      const results = await Promise.all([change(), change()])
      expect(results.map((res) => res.status)).toEqual([200, 200])
      expect((await Promise.all(results.map((res) => res.json()))).sort()).toEqual([false, true])
      const current = await (await request()).json()
      if (action === "pause") {
        expect(current).toEqual({ objective: goal.objective, status: "paused", revision: expect.any(String) })
        expect(current.revision).not.toBe(goal.revision)
      }
      if (action === "clear") expect(current).toBeNull()
      expect(cancelled).toEqual([])
      expect(() => SessionPrompt.assertNotBusy(id)).toThrow(Session.BusyError)
    })
  }),
)

test.each(["missing", "paused", "complete"] as const)(
  "goal controls preserve unrelated work when the goal is %s",
  (status) =>
    setup(async (request, id) => {
      if (status !== "missing") await SessionGoal.set(id, "Old objective")
      if (status === "paused") await SessionGoal.pause(id)
      if (status === "complete") await SessionGoal.complete(id)
      const goal = (await SessionGoal.get(id)) ?? null

      await work(id, async (cancelled) => {
        const res = await request()
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual(goal)
        const pause = await request("/pause", "POST")
        expect(pause.status).toBe(200)
        expect(await pause.json()).toBe(false)
        expect(await (await request()).json()).toEqual(goal)
        const clear = await request("", "DELETE")
        expect(clear.status).toBe(200)
        expect(await clear.json()).toBe(goal !== null)
        expect(await (await request()).json()).toBeNull()
        expect(cancelled).toEqual([])
        expect(() => SessionPrompt.assertNotBusy(id)).toThrow(Session.BusyError)
      })
    }),
)

test.each([
  ["pause", "matching", "worker"],
  ["clear", "matching", "worker"],
  ["pause", "replacement", "worker"],
  ["clear", "replacement", "worker"],
  ["interrupt", "matching", "reviewer"],
  ["pause", "matching", "reviewer"],
  ["clear", "matching", "reviewer"],
  ["pause", "replacement", "reviewer"],
  ["clear", "replacement", "reviewer"],
] as const)("%s controls the %s goal during the %s request", async (action, revision, phase) => {
  const ready = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: { tools?: unknown[] }[] = []
  const count = phase === "worker" ? 1 : 2
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body: { tools?: unknown[] } = await req.json()
      const index = requests.push(body)
      if (index > count) return new Response("Unexpected model request", { status: 400 })
      if (index === count) {
        ready.resolve()
        await release.promise
      }
      const content = index === 1 ? "The worker claims it is done." : '{"verdict":"done","reason":"Verified."}'
      const chunk = { id: "reply", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      })
    },
  })

  await setup(
    async (request, id, interrupt) => {
      const cancelled: Session.Info["id"][] = []
      const off = Bus.subscribe(SessionPrompt.Event.Cancelled, (event) => cancelled.push(event.properties.sessionID))
      const job = SessionPrompt.command({
        sessionID: id,
        command: "goal",
        arguments: "Original objective",
        agent: "build",
        model: "goal-test/test",
      }).catch((err: unknown) => {
        if (!SessionPrompt.isCancelled(err, "user")) throw err
      })
      try {
        await Promise.race([
          ready.promise,
          job.then(() => {
            throw new Error(`Goal command ended before starting the ${phase} request`)
          }),
        ])
        expect(requests[0].tools?.length).toBeGreaterThan(0)
        if (phase === "reviewer") expect(requests[1].tools ?? []).toEqual([])
        expect(SessionStatus.get(id)).toEqual({ type: "busy", goal: phase === "worker" ? "running" : "reviewing" })
        expect(await (await request()).json()).toMatchObject({ objective: "Original objective", status: "active" })
        if (revision === "replacement") await SessionGoal.set(id, "Replacement objective")
        const change = () => {
          if (action === "interrupt") return interrupt()
          return action === "pause" ? request("/pause", "POST") : request("", "DELETE")
        }
        const res = await change()
        expect(res.status).toBe(200)
        expect(await res.json()).toBe(true)
        if (action !== "interrupt") expect(await (await change()).json()).toBe(false)
        if (revision === "matching") {
          expect(cancelled).toEqual([id])
          expect(() => SessionPrompt.assertNotBusy(id)).not.toThrow()
          expect(SessionStatus.get(id)).toEqual({ type: "idle" })
        } else {
          expect(cancelled).toEqual([])
          expect(() => SessionPrompt.assertNotBusy(id)).toThrow(Session.BusyError)
        }
        const before = action === "interrupt" ? undefined : await (await request()).json()
        release.resolve()
        await job
        expect(SessionStatus.get(id)).toEqual({ type: "idle" })
        const current = await (await request()).json()
        if (action !== "interrupt") expect(current).toEqual(before)
        if (action === "clear") expect(current).toBeNull()
        if (action !== "clear")
          expect(current).toMatchObject({
            objective: revision === "matching" ? "Original objective" : "Replacement objective",
            status: "paused",
          })
        expect(requests).toHaveLength(count)
      } finally {
        off()
        release.resolve()
        await SessionPrompt.cancel(id)
        await job.catch(() => {})
      }
    },
    {
      model: "goal-test/test",
      enabled_providers: ["goal-test"],
      provider: {
        "goal-test": {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: `${server.url.origin}/v1`, apiKey: "test" },
          models: { test: { name: "Test", limit: { context: 128000, output: 1000 } } },
        },
      },
    },
  )
})

async function work(id: Session.Info["id"], fn: (cancelled: Session.Info["id"][]) => Promise<void>) {
  const cancelled: Session.Info["id"][] = []
  const ready = Promise.withResolvers<void>()
  const off = Bus.subscribe(SessionPrompt.Event.Cancelled, (event) => cancelled.push(event.properties.sessionID))
  const stop = Bus.subscribe(MessageV2.Event.PartUpdated, ({ properties }) => {
    const part = properties.part
    if (part.sessionID !== id || part.type !== "tool" || part.state.status !== "running") return
    if (typeof part.state.metadata?.output === "string" && part.state.metadata.output.includes("ready")) ready.resolve()
  })
  const job = SessionPrompt.shell({
    sessionID: id,
    agent: "build",
    model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
    command: "printf ready; sleep 30",
  })
  try {
    await Promise.race([
      ready.promise,
      job.then(() => {
        throw new Error("Shell exited before test was ready")
      }),
    ])
    await fn(cancelled)
  } finally {
    stop()
    off()
    SessionPrompt.cancel(id)
    await job
  }
}
