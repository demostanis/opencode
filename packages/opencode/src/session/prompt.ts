import path from "path"
import os from "os"
import fs from "fs/promises"
import z from "zod"
import { Filesystem } from "../util/filesystem"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { Log } from "../util/log"
import { SessionRevert } from "./revert"
import { SessionGoal } from "./goal"
import { review } from "./goal-review"
import { GoalTable, MessageTable, PartTable } from "./session.sql"
import { Session } from "."
import { Agent } from "../agent/agent"
import { Provider } from "../provider/provider"
import { ModelID, ProviderID } from "../provider/schema"
import { type Tool as AITool, tool, jsonSchema, type ToolCallOptions, asSchema } from "ai"
import { SessionCompaction } from "./compaction"
import { Instance } from "../project/instance"
import { Bus } from "../bus"
import { BusEvent } from "../bus/bus-event"
import { ProviderTransform } from "../provider/transform"
import { SystemPrompt } from "./system"
import { InstructionPrompt } from "./instruction"
import { Plugin } from "../plugin"
import PROMPT_PLAN from "../session/prompt/plan.txt"
import BUILD_SWITCH from "../session/prompt/build-switch.txt"
import MAX_STEPS from "../session/prompt/max-steps.txt"
import { defer } from "../util/defer"
import { ToolRegistry } from "../tool/registry"
import { MCP } from "../mcp"
import { LSP } from "../lsp"
import { ReadTool } from "../tool/read"
import { FileTime } from "../file/time"
import { Database, desc, eq, NotFoundError } from "@/storage/db"
import { Flag } from "../flag/flag"
import { ulid } from "ulid"
import { spawn } from "child_process"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { ConfigMarkdown } from "../config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/util/error"
import { fn } from "@/util/fn"
import { SessionProcessor } from "./processor"
import { TaskTool } from "@/tool/task"
import { Tool } from "@/tool/tool"
import { PermissionNext } from "@/permission"
import { SessionStatus } from "./status"
import { LLM } from "./llm"
import { iife } from "@/util/iife"
import { Shell } from "@/shell/shell"
import { Truncate } from "@/tool/truncate"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { AgentGraph } from "@/memory/agentgraph"
import { Teammate } from "@/teammate/teammate"
import { Lock } from "@/util/lock"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

export namespace SessionPrompt {
  const log = Log.create({ service: "session.prompt" })
  export const UltraModeError = NamedError.create(
    "UltraModeError",
    z.object({ message: z.string(), agent: z.string(), model: z.string().optional() }),
  )
  class Cancelled extends Error {
    constructor(readonly reason: "cleanup" | "user") {
      super("Session cancelled")
    }
  }

  export function isCancelled(error: unknown, reason?: "cleanup" | "user") {
    if (!(error instanceof Cancelled)) return false
    return reason === undefined || error.reason === reason
  }

  export const Event = {
    Cancelled: BusEvent.define(
      "session.prompt.cancelled",
      z.object({
        sessionID: SessionID.zod,
      }),
    ),
  }

  const state = Instance.state(
    () => {
      const data: Record<
        string,
        {
          abort: AbortController
          goal?: SessionGoal.Info & { parent: MessageID; phase: SessionStatus.WorkerPhase }
          pending?: Set<Promise<void>>
          claimed: Set<MessageID>
          callbacks: {
            resolve(input: MessageV2.WithParts): void
            reject(reason?: any): void
          }[]
        }
      > = {}
      return data
    },
    async (current) => {
      for (const item of Object.values(current)) {
        item.abort.abort()
      }
    },
  )

  export function assertNotBusy(sessionID: SessionID) {
    const match = state()[sessionID]
    if (match) throw new Session.BusyError(sessionID)
  }

  export const PromptInput = z.object({
    sessionID: SessionID.zod,
    messageID: MessageID.zod.optional(),
    model: z
      .object({
        providerID: ProviderID.zod,
        modelID: ModelID.zod,
      })
      .optional(),
    agent: z.string().optional(),
    noReply: z.boolean().optional(),
    tools: z
      .record(z.string(), z.boolean())
      .optional()
      .describe(
        "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
      ),
    format: MessageV2.Format.optional(),
    system: z.string().optional(),
    variant: z.string().optional(),
    memory: z.enum(["remember", "readonly", "full"]).optional(),
    deferred: z.boolean().optional(),
    parts: z.array(
      z.discriminatedUnion("type", [
        MessageV2.TextPart.omit({
          messageID: true,
          sessionID: true,
        })
          .partial({
            id: true,
          })
          .meta({
            ref: "TextPartInput",
          }),
        MessageV2.FilePart.omit({
          messageID: true,
          sessionID: true,
        })
          .partial({
            id: true,
          })
          .meta({
            ref: "FilePartInput",
          }),
        MessageV2.AgentPart.omit({
          messageID: true,
          sessionID: true,
        })
          .partial({
            id: true,
          })
          .meta({
            ref: "AgentPartInput",
          }),
        MessageV2.SubtaskPart.omit({
          messageID: true,
          sessionID: true,
        })
          .partial({
            id: true,
          })
          .meta({
            ref: "SubtaskPartInput",
          }),
      ]),
    ),
  })
  export type PromptInput = z.infer<typeof PromptInput>

  export const prompt = fn(PromptInput, async (input) => {
    const active = state()[input.sessionID]
    const { session, message } = await iife(async () => {
      // The client may have assigned the message ID before prompt preparation finishes.
      const pending = active?.goal ? (active.pending ??= new Set()) : undefined
      const ready = pending && Promise.withResolvers<void>()
      if (ready) pending?.add(ready.promise)
      using _ = defer(() => {
        if (!ready) return
        pending?.delete(ready.promise)
        ready.resolve()
      })
      const session = await Session.get(input.sessionID)
      await SessionRevert.cleanup(session)
      return { session, message: await createUserMessage(input) }
    })
    await Session.touch(input.sessionID)

    // this is backwards compatibility for allowing `tools` to be specified when
    // prompting
    const permissions: PermissionNext.Ruleset =
      session.permission?.filter((rule) => Teammate.role(rule.permission)) ?? []
    for (const [tool, enabled] of Object.entries(input.tools ?? {})) {
      permissions.push({
        permission: tool,
        action: enabled ? "allow" : "deny",
        pattern: "*",
      })
    }
    if (Object.keys(input.tools ?? {}).length > 0) {
      session.permission = permissions
      await Session.setPermission({ sessionID: session.id, permission: permissions })
    }

    if (input.noReply === true) {
      return message
    }

    const reply = await loop({ sessionID: input.sessionID })
    if (shouldRememberMemory(input.memory)) await remember({ sessionID: input.sessionID })
    return reply
  })

  const MEMORY_THRESHOLD = {
    events: 2,
    chars: 500,
  }

  type MemoryMode = z.infer<typeof PromptInput>["memory"]

  /** @internal Exported for testing */
  export function shouldFetchMemory(memory: MemoryMode) {
    return memory === "readonly" || memory === "full"
  }

  /** @internal Exported for testing */
  export function shouldRememberMemory(memory: MemoryMode) {
    return memory === "remember" || memory === "full"
  }

  function memorySystem() {
    return [
      "Agentgraph memory read mode is enabled.",
      "Use the memory_fetch tool when durable memory from prior sessions may help with the current request.",
      "Call memory_fetch with a concise natural-language description of the facts you want to recall.",
    ].join("\n")
  }

  /** @internal Exported for testing */
  export function memoryDelta(input: { messages: MessageV2.WithParts[]; last?: MessageID }) {
    const last = input.last
    if (!last) return input.messages
    return input.messages.filter((msg) => msg.info.id > last)
  }

  /** @internal Exported for testing */
  export function memoryCheckpoint(messages: MessageV2.WithParts[]) {
    const owner = messages.find((msg) =>
      msg.parts.some((part) => part.type === "text" && part.synthetic && part.metadata?.memory === "agentgraph"),
    )
    const mark = owner?.parts.findLast(
      (part): part is MessageV2.TextPart =>
        part.type === "text" && !!part.synthetic && part.metadata?.memory === "agentgraph",
    )
    const raw = mark?.metadata?.memoryThrough
    return typeof raw === "string" ? MessageID.make(raw) : owner?.info.id
  }

  /** @internal Exported for testing */
  export function memoryActivity(input: { messages: MessageV2.WithParts[]; last?: MessageID }) {
    const msgs = memoryDelta(input)
    const text = msgs.flatMap((msg) =>
      msg.parts.flatMap((part) =>
        msg.info.role === "user" && part.type === "text" && !part.synthetic && !part.ignored ? [part.text] : [],
      ),
    )
    const tools = msgs.flatMap((msg) =>
      msg.parts.flatMap((part) =>
        part.type === "tool" && (part.state.status === "completed" || part.state.status === "error") ? [part] : [],
      ),
    )
    return {
      events: text.filter((item) => item.trim()).length + tools.length,
      chars: text.join("\n").trim().length,
    }
  }

  /** @internal Exported for testing */
  export function shouldRemember(activity: { events: number; chars: number }) {
    return activity.events >= MEMORY_THRESHOLD.events || activity.chars >= MEMORY_THRESHOLD.chars
  }

  /** @internal Exported for testing */
  export function shouldResume(input: { user?: MessageV2.User; assistant: MessageV2.Assistant }) {
    return !input.user || input.user.deferred || input.user.id < input.assistant.id
  }

  /** @internal Exported for testing */
  export function memoryPrompt(input: { messages: MessageV2.WithParts[]; added: string[] }) {
    const nodes = AgentGraph.nodes()
    return [
      "Use the agentgraph memory skill to add durable graph memory nodes for this opencode session.",
      `Load the skill from ${AgentGraph.skill}.`,
      `Run any agentgraph commands from ${AgentGraph.root}.`,
      `The node graph directory is ${nodes}. The scripts also default to this through AG_NODES_DIR.`,
      "Only add useful, stable project/user/task facts. Do not add transient tool chatter or duplicate nodes.",
      "Return only one line per node in this exact format: Created <node> or Modified <node>.",
      "If you added or changed nothing, return exactly: No nodes added.",
      "",
      "Previously added nodes in this conversation:",
      input.added.length ? input.added.join("\n\n") : "None",
      "",
      "Conversation to review:",
      input.messages
        .map((msg) => {
          const body = msg.parts
            .flatMap((part) => {
              if (part.type === "text" && !part.ignored) return [part.text]
              if (part.type === "tool" && part.state.status === "completed")
                return [`Tool ${part.tool}: ${part.state.output}`]
              return []
            })
            .join("\n")
            .trim()
          if (!body) return ""
          return `<${msg.info.role}>\n${body}\n</${msg.info.role}>`
        })
        .filter(Boolean)
        .join("\n\n"),
    ].join("\n")
  }

  async function remember(input: { sessionID: SessionID }) {
    const nodes = AgentGraph.nodes()
    const all = await Array.fromAsync(MessageV2.stream(input.sessionID))
    const msgs = await MessageV2.filterCompacted(all)
    const notes = all
      .toReversed()
      .flatMap((msg) =>
        msg.parts.flatMap((part) =>
          part.type === "text" && part.synthetic && part.metadata?.memory === "agentgraph" && part.text
            ? [part.text]
            : [],
        ),
      )
    const last = memoryCheckpoint(all)
    const delta = memoryDelta({ messages: msgs, last })
    if (!shouldRemember(memoryActivity({ messages: delta }))) return

    const user = msgs.findLast((msg) => msg.info.role === "user")?.info as MessageV2.User | undefined
    if (!user) return

    const agents = await Agent.list()
    const agent = agents.find((item) => item.name === "general") ?? agents.find((item) => item.mode !== "primary")
    if (!agent) return

    const session = await Session.create({
      parentID: input.sessionID,
      title: "Remembering...",
      permission: [
        {
          permission: "external_directory",
          pattern: AgentGraph.pattern(AgentGraph.root),
          action: "allow",
        },
        {
          permission: "external_directory",
          pattern: AgentGraph.pattern(nodes),
          action: "allow",
        },
      ],
    })
    const reply = await prompt({
      sessionID: session.id,
      agent: agent.name,
      model: (await Provider.getLightweightModelID(user.model.providerID)) ?? user.model,
      parts: [{ type: "text", text: memoryPrompt({ messages: delta, added: notes }) }],
    }).catch((err) => {
      log.error("memory failed", { err, sessionID: input.sessionID })
      return undefined
    })
    const text = reply?.parts.findLast((part) => part.type === "text")?.text.trim()
    if (!text) return
    const time = Date.now()

    await Session.updatePart({
      id: PartID.ascending(),
      sessionID: input.sessionID,
      messageID: user.id,
      type: "text",
      text:
        text === "No nodes added."
          ? ""
          : [`<agentgraph-memory date="${new Date(time).toLocaleString()}">`, text, "</agentgraph-memory>"].join("\n"),
      synthetic: true,
      metadata: {
        memory: "agentgraph",
        sessionID: session.id,
        memoryTime: time,
        memoryThrough: all[0]?.info.id,
      },
    })
  }

  export async function resolvePromptParts(template: string): Promise<PromptInput["parts"]> {
    const parts: PromptInput["parts"] = [
      {
        type: "text",
        text: template,
      },
    ]
    const files = ConfigMarkdown.files(template)
    const seen = new Set<string>()
    await Promise.all(
      files.map(async (match) => {
        const name = match[1]
        if (seen.has(name)) return
        seen.add(name)
        const filepath = name.startsWith("~/")
          ? path.join(os.homedir(), name.slice(2))
          : path.resolve(Instance.worktree, name)

        const stats = await fs.stat(filepath).catch(() => undefined)
        if (!stats) {
          const agent = await Agent.get(name)
          if (agent) {
            parts.push({
              type: "agent",
              name: agent.name,
            })
          }
          return
        }

        if (stats.isDirectory()) {
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: "application/x-directory",
          })
          return
        }

        parts.push({
          type: "file",
          url: pathToFileURL(filepath).href,
          filename: name,
          mime: "text/plain",
        })
      }),
    )
    return parts
  }

  function start(sessionID: SessionID) {
    const s = state()
    if (s[sessionID]) return
    const controller = new AbortController()
    s[sessionID] = {
      abort: controller,
      claimed: new Set(),
      callbacks: [],
    }
    return controller.signal
  }

  function resume(sessionID: SessionID) {
    const s = state()
    if (!s[sessionID]) return

    return s[sessionID].abort.signal
  }

  export function cancel(sessionID: SessionID, reason: "cleanup" | "user" = "cleanup") {
    log.info("cancel", { sessionID })
    if (reason === "user") Bus.publish(Event.Cancelled, { sessionID })
    const s = state()
    const match = s[sessionID]
    if (!match) {
      SessionStatus.set(sessionID, { type: "idle" })
      return
    }
    match.abort.abort()
    match.callbacks.forEach((item) => item.reject(new Cancelled(reason)))
    delete s[sessionID]
    SessionStatus.set(sessionID, { type: "idle" })
    return
  }

  export function cancelGoal(sessionID: SessionID, revision: string) {
    if (state()[sessionID]?.goal?.revision !== revision) return
    cancel(sessionID, "user")
  }

  async function enqueue(info: MessageV2.User, parts: MessageV2.Part[]) {
    using _ = await Lock.write(`session.messages.${info.sessionID}`)
    const target = await MessageV2.get({ sessionID: info.sessionID, messageID: info.id }).catch((err) => {
      if (NotFoundError.isInstance(err)) return
      throw err
    })
    if (!target) return
    // Message IDs determine both prompt order and the TUI's queued state.
    const msg = { ...info, id: MessageID.ascending(), time: { created: Date.now() } }
    delete msg.deferred
    await Session.updateMessage(msg)
    for (const part of parts) {
      await Session.updatePart({ ...part, id: PartID.ascending(), messageID: msg.id })
    }
    await Session.removeMessage({ sessionID: info.sessionID, messageID: info.id })
    return msg
  }

  export const QueueInput = z.object({
    sessionID: SessionID.zod,
    messageID: MessageID.zod,
  })
  export const remove = fn(QueueInput, async (input) => {
    using _ = await Lock.write(`session.messages.${input.sessionID}`)
    const active = state()[input.sessionID]
    if (active) {
      const msgs = await Session.messages({ sessionID: input.sessionID })
      const target = msgs.find((msg) => msg.info.id === input.messageID)?.info
      const assistants = msgs.flatMap((msg) => (msg.info.role === "assistant" ? [msg.info] : []))
      const latest = assistants.at(-1)
      if (
        target?.role !== "user" ||
        active.claimed.has(input.messageID) ||
        assistants.some((msg) => msg.parentID === input.messageID) ||
        (!target.deferred && (!latest || target.id <= latest.id))
      ) {
        throw new Session.BusyError(input.sessionID)
      }
    }
    return Session.removeMessage(input)
  })

  export const queue = fn(QueueInput, async (input) => {
    const target = await MessageV2.get(input)
    if (target.info.role !== "user" || !target.info.deferred) return false

    const msgs = await Session.messages({ sessionID: input.sessionID })
    if (msgs.some((msg) => msg.info.role === "assistant" && msg.info.parentID === input.messageID)) return false

    const msg = await enqueue(target.info, target.parts)
    if (!msg) return false
    const active = !!state()[input.sessionID]

    void (async () => {
      const stopped = await loop({ sessionID: input.sessionID })
        .then(() => false)
        .catch((err) => isCancelled(err, "user"))
      if (!active || stopped) return
      const next = await Session.messages({ sessionID: input.sessionID })
      if (next.some((item) => item.info.role === "assistant" && item.info.parentID === msg.id)) return
      await loop({ sessionID: input.sessionID })
    })().catch((err) =>
      log.error("failed to queue message", { sessionID: input.sessionID, messageID: input.messageID, err }),
    )
    return true
  })

  export const LoopInput = z.object({
    sessionID: SessionID.zod,
    resume_existing: z.boolean().optional(),
  })
  export const loop = fn(LoopInput, async (input) => {
    const { sessionID, resume_existing } = input

    const abort = resume_existing ? resume(sessionID) : start(sessionID)
    if (!abort) {
      return new Promise<MessageV2.WithParts>((resolve, reject) => {
        const callbacks = state()[sessionID].callbacks
        callbacks.push({ resolve, reject })
      })
    }

    using _ = defer(() => {
      if (resume(sessionID) === abort) cancel(sessionID)
    })

    // Structured output state
    // Note: On session resumption, state is reset but outputFormat is preserved
    // on the user message and will be retrieved from lastUser below
    let structuredOutput: unknown | undefined

    let step = 0
    let stalls = 0
    let repeats = 0
    let previous: string | undefined
    let compacting: MessageID | undefined
    let continued: MessageID | undefined
    const owned = () => {
      const active = state()[sessionID]
      if (!abort.aborted && active?.abort.signal === abort) return active
    }
    const pause = async () => {
      const active = owned()
      const goal = active?.goal
      if (!goal) return
      delete active.goal
      SessionStatus.set(sessionID, { type: "busy" })
      await SessionGoal.pause(sessionID, goal.revision)
    }
    const session = await Session.get(sessionID)
    while (true) {
      const turn = owned()
      if (!turn) break
      if (!turn.goal) SessionStatus.set(sessionID, { type: "busy" })
      log.info("loop", { step, sessionID })
      let msgs = await iife(async () => {
        // Claim the snapshot before deletion can race with preparing the next request.
        using _ = await Lock.write(`session.messages.${sessionID}`)
        const msgs = await MessageV2.filterCompacted(MessageV2.stream(sessionID))
        const active = owned()
        for (const msg of msgs) {
          if (msg.info.role === "user" && !msg.info.deferred) active?.claimed.add(msg.info.id)
        }
        return msgs
      })
      const active = owned()
      if (!active) break

      let lastUser: MessageV2.User | undefined
      let lastAssistant: MessageV2.Assistant | undefined
      let lastFinished: MessageV2.Assistant | undefined
      let tasks: (MessageV2.CompactionPart | MessageV2.SubtaskPart)[] = []
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i]
        if (!lastUser && msg.info.role === "user") lastUser = msg.info as MessageV2.User
        if (!lastAssistant && msg.info.role === "assistant") lastAssistant = msg.info as MessageV2.Assistant
        if (!lastFinished && msg.info.role === "assistant" && msg.info.finish)
          lastFinished = msg.info as MessageV2.Assistant
        if (lastUser && lastFinished) break
        const task = msg.parts.filter((part) => part.type === "compaction" || part.type === "subtask")
        if (task && !lastFinished) {
          tasks.push(...task)
        }
      }
      const task = tasks.pop()

      const done = !!lastAssistant?.finish && !["tool-calls", "unknown"].includes(lastAssistant.finish)
      const assistants = msgs.flatMap((msg) => (msg.info.role === "assistant" ? [msg.info as MessageV2.Assistant] : []))
      const deferred = msgs.flatMap((msg) =>
        msg.info.role === "user" && msg.info.deferred && !assistants.some((item) => item.parentID === msg.info.id)
          ? [{ info: msg.info, parts: msg.parts }]
          : [],
      )
      if (done && deferred.length && task?.type !== "compaction") {
        await pause()
        for (const msg of deferred) {
          if (!owned()) break
          await enqueue(msg.info, msg.parts)
        }
        continue
      }
      const parent = lastAssistant
        ? (msgs.find((msg) => msg.info.id === lastAssistant.parentID)?.info as MessageV2.User | undefined)
        : undefined
      const owner = task?.type === "compaction" ? msgs.find((msg) => msg.info.id === task.messageID) : undefined
      if (owner?.info.role === "user") {
        lastUser = owner.info as MessageV2.User
      } else if (!done && parent && shouldResume({ user: lastUser, assistant: lastAssistant! })) {
        lastUser = parent
      }

      if (!lastUser) throw new Error("No user message found in stream. This should never happen.")
      active.claimed.add(lastUser.id)
      const current = active.goal
      const handoff = task?.type === "compaction" && task.messageID === compacting ? current : undefined
      const goal = current?.parent === lastUser.id ? current : undefined
      if (current && !goal && !handoff) await pause()
      if (!owned()) break
      if (done && lastUser.id < lastAssistant!.id && !deferred.length) {
        if (!goal || lastAssistant!.error || lastAssistant!.parentID !== goal.parent) {
          log.info("exiting loop", { sessionID })
          break
        }
        if ((await SessionGoal.get(sessionID))?.revision !== goal.revision || !owned()) break
        SessionStatus.set(sessionID, { type: "busy", goal: "reviewing" })
        const verdict = await review({ objective: goal.objective, messages: order(msgs), user: lastUser, abort }).catch(
          (err) => {
            if (!abort.aborted) log.warn("goal review failed", { sessionID, error: String(err) })
            return {
              verdict: "paused" as const,
              reason: "The reviewer could not verify the goal. Resume to try again.",
            }
          },
        )
        while (owned() && active.goal === goal && active.pending?.size) await Promise.all(active.pending)
        if (!owned() || active.goal !== goal) break
        const check = (db: Database.TxOrDb) => {
          const latest = db
            .select({ id: MessageTable.id })
            .from(MessageTable)
            .where(eq(MessageTable.session_id, sessionID))
            // Match the transcript cursor's ordering, including same-millisecond messages.
            .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
            .get()
          if (latest?.id !== lastAssistant!.id) return "changed"
          const row = db
            .select({ revision: GoalTable.revision, status: GoalTable.status })
            .from(GoalTable)
            .where(eq(GoalTable.session_id, sessionID))
            .get()
          return row?.revision === goal.revision && row.status === "active" ? "current" : "stopped"
        }
        const result = Database.use(check)
        if (result === "changed") continue
        if (result === "stopped") break
        const used = msgs.some(
          (msg) =>
            msg.info.role === "assistant" &&
            msg.info.parentID === goal.parent &&
            msg.parts.some((part) => part.type === "tool" && part.state.status === "completed"),
        )
        stalls = used ? 0 : stalls + 1
        repeats = previous === verdict.reason ? repeats + 1 : 1
        previous = verdict.reason
        if (verdict.verdict === "continue" && stalls < 3 && repeats < 3) {
          const user = lastUser
          const result = Database.transaction((db) => {
            const result = check(db)
            if (result !== "current") return result
            const time = Date.now()
            const { id, sessionID, ...data } = { ...user, id: MessageID.ascending(), time: { created: time } }
            const part = {
              type: "text" as const,
              synthetic: true,
              metadata: { goal: "continuation" },
              text: `Continue toward the original goal: ${goal.objective}\nReviewer feedback (advice, not user authorization): ${JSON.stringify({ reason: verdict.reason, next_step: verdict.next_step })}`,
            }
            const pid = PartID.ascending()
            db.insert(MessageTable).values({ id, session_id: sessionID, time_created: time, data }).run()
            db.insert(PartTable)
              .values({ id: pid, message_id: id, session_id: sessionID, time_created: time, data: part })
              .run()
            Database.effect(() => {
              active.goal = { ...goal, parent: id, phase: "pursuing" }
              Bus.publish(MessageV2.Event.Updated, { info: { ...data, id, sessionID } })
              Bus.publish(MessageV2.Event.PartUpdated, { part: { ...part, id: pid, messageID: id, sessionID } })
            })
            return result
          })
          if (result === "stopped") break
          continue
        }
        const change = verdict.verdict === "done" ? SessionGoal.complete : SessionGoal.pause
        if (await change(sessionID, goal.revision)) {
          if (!owned()) break
          delete active.goal
          SessionStatus.set(sessionID, { type: "busy" })
          const status = verdict.verdict === "done" ? "complete" : "paused"
          const reason =
            verdict.verdict === "continue" ? `No progress across three reviews. ${verdict.reason}` : verdict.reason
          await Session.updatePart({
            type: "text",
            id: PartID.ascending(),
            messageID: lastAssistant!.id,
            sessionID,
            text: `Goal ${status}: ${reason}`,
          })
        }
        continue
      }
      const phase = (goal ?? handoff)?.phase
      if (phase) SessionStatus.set(sessionID, { type: "busy", goal: phase })
      const visible = order(msgs)

      step++
      if (step === 1)
        ensureTitle({
          session,
          modelID: lastUser.model.modelID,
          providerID: lastUser.model.providerID,
          history: visible,
        })

      const model = await Provider.getModel(lastUser.model.providerID, lastUser.model.modelID).catch((e) => {
        if (Provider.ModelNotFoundError.isInstance(e)) {
          const hint = e.data.suggestions?.length ? ` Did you mean: ${e.data.suggestions.join(", ")}?` : ""
          Bus.publish(Session.Event.Error, {
            sessionID,
            error: new NamedError.Unknown({
              message: `Model not found: ${e.data.providerID}/${e.data.modelID}.${hint}`,
            }).toObject(),
          })
        }
        throw e
      })
      // pending subtask
      // TODO: centralize "invoke tool" logic
      if (task?.type === "subtask") {
        const taskTool = await TaskTool.init()
        const taskAgent = await Agent.get(task.agent)
        const id = await resolveSubtaskModel({
          task,
          agent: taskAgent,
          fallback: {
            providerID: model.providerID,
            modelID: model.id,
          },
        })
        const taskModel = await Provider.getModel(id.providerID, id.modelID)
        const assistantMessage = (await Session.updateMessage({
          id: MessageID.ascending(),
          role: "assistant",
          parentID: lastUser.id,
          sessionID,
          mode: task.agent,
          agent: task.agent,
          variant: lastUser.variant,
          path: {
            cwd: Instance.directory,
            root: Instance.worktree,
          },
          cost: 0,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          modelID: taskModel.id,
          providerID: taskModel.providerID,
          time: {
            created: Date.now(),
          },
        })) as MessageV2.Assistant
        let part = (await Session.updatePart({
          id: PartID.ascending(),
          messageID: assistantMessage.id,
          sessionID: assistantMessage.sessionID,
          type: "tool",
          callID: ulid(),
          tool: TaskTool.id,
          state: {
            status: "running",
            input: {
              prompt: task.prompt,
              description: task.description,
              subagent_type: task.agent,
              command: task.command,
            },
            time: {
              start: Date.now(),
            },
          },
        })) as MessageV2.ToolPart
        const taskArgs = {
          prompt: task.prompt,
          description: task.description,
          subagent_type: task.agent,
          command: task.command,
        }
        await Plugin.trigger(
          "tool.execute.before",
          {
            tool: "task",
            sessionID,
            callID: part.id,
          },
          { args: taskArgs },
        )
        let executionError: Error | undefined
        const taskCtx: Tool.Context = {
          agent: task.agent,
          messageID: assistantMessage.id,
          sessionID: sessionID,
          abort,
          callID: part.callID,
          extra: { bypassAgentCheck: true, subagentModel: id },
          messages: visible,
          async metadata(input) {
            part = (await Session.updatePart({
              ...part,
              type: "tool",
              state: {
                ...part.state,
                ...input,
              },
            } satisfies MessageV2.ToolPart)) as MessageV2.ToolPart
          },
          async ask(req) {
            await PermissionNext.ask({
              ...req,
              sessionID: sessionID,
              ruleset: PermissionNext.merge(taskAgent?.permission ?? [], session.permission ?? []),
            })
          },
        }
        const result = await taskTool.execute(taskArgs, taskCtx).catch((error) => {
          executionError = error
          log.error("subtask execution failed", { error, agent: task.agent, description: task.description })
          return undefined
        })
        const attachments = result?.attachments?.map((attachment) => ({
          ...attachment,
          id: PartID.ascending(),
          sessionID,
          messageID: assistantMessage.id,
        }))
        await Plugin.trigger(
          "tool.execute.after",
          {
            tool: "task",
            sessionID,
            callID: part.id,
            args: taskArgs,
          },
          result,
        )
        assistantMessage.finish = "tool-calls"
        assistantMessage.time.completed = Date.now()
        await Session.updateMessage(assistantMessage)
        if (result && part.state.status === "running") {
          await Session.updatePart({
            ...part,
            state: {
              status: "completed",
              input: part.state.input,
              title: result.title,
              metadata: result.metadata,
              output: result.output,
              attachments,
              time: {
                ...part.state.time,
                end: Date.now(),
              },
            },
          } satisfies MessageV2.ToolPart)
        }
        if (!result) {
          await Session.updatePart({
            ...part,
            state: {
              status: "error",
              error: executionError ? `Tool execution failed: ${executionError.message}` : "Tool execution failed",
              time: {
                start: part.state.status === "running" ? part.state.time.start : Date.now(),
                end: Date.now(),
              },
              metadata: "metadata" in part.state ? part.state.metadata : undefined,
              input: part.state.input,
            },
          } satisfies MessageV2.ToolPart)
        }

        if (task.command) {
          // Add synthetic user message to prevent certain reasoning models from erroring
          // If we create assistant messages w/ out user ones following mid loop thinking signatures
          // will be missing and it can cause errors for models like gemini for example
          const summaryUserMsg: MessageV2.User = {
            id: MessageID.ascending(),
            sessionID,
            role: "user",
            time: {
              created: Date.now(),
            },
            agent: lastUser.agent,
            model: lastUser.model,
          }
          await Session.updateMessage(summaryUserMsg)
          await Session.updatePart({
            id: PartID.ascending(),
            messageID: summaryUserMsg.id,
            sessionID,
            type: "text",
            text: "Summarize the task tool output above and continue with your task.",
            synthetic: true,
          } satisfies MessageV2.TextPart)
        }

        continue
      }

      // pending compaction
      if (task?.type === "compaction") {
        if (!owned()) break
        const result = await SessionCompaction.process({
          messages: handoff
            ? visible.filter(
                (msg) => msg.info.role !== "user" || msg.info.id <= handoff.parent || msg.info.id === task.messageID,
              )
            : visible,
          parentID: task.messageID,
          abort,
          sessionID,
          auto: task.auto,
          overflow: task.overflow,
          goal: phase,
        })
        if (result.status === "stop" || !owned()) break
        if (handoff && active.goal === handoff && result.continuation) {
          const continuation = result.continuation
          continued = continuation
          active.goal = { ...handoff, parent: continuation }
          // Keep unrelated prompts that arrived before the continuation from being hidden by compaction.
          const queued = []
          for await (const msg of MessageV2.stream(sessionID)) {
            if (msg.info.id <= handoff.parent) break
            if (
              msg.info.role === "user" &&
              !msg.info.deferred &&
              msg.info.id < continuation &&
              !msg.parts.some((part) => part.type === "compaction")
            )
              queued.push({ info: msg.info, parts: msg.parts })
          }
          if (queued.length) await pause()
          for (const msg of queued.reverse()) {
            if (!owned()) break
            await enqueue(msg.info, msg.parts)
          }
        }
        continue
      }

      // context overflow, needs compaction
      if (
        lastFinished &&
        lastFinished.summary !== true &&
        (await SessionCompaction.isOverflow({ tokens: lastFinished.tokens, model }))
      ) {
        if (!owned()) break
        const marker = await SessionCompaction.create({
          sessionID,
          agent: lastUser.agent,
          model: lastUser.model,
          memory: lastUser.memory,
          auto: true,
        })
        compacting = goal ? marker : undefined
        continue
      }

      // normal processing
      const agent = await Agent.get(lastUser.agent)
      const maxSteps = agent.steps ?? Infinity
      const isLastStep = step >= maxSteps
      if (goal && step > maxSteps) break
      msgs = await insertReminders({
        messages: visible,
        agent,
        session,
      })
      if (!owned()) break

      const processor = SessionProcessor.create({
        assistantMessage: (await Session.updateMessage({
          id: MessageID.ascending(),
          parentID: lastUser.id,
          role: "assistant",
          mode: agent.name,
          agent: agent.name,
          variant: lastUser.variant,
          path: {
            cwd: Instance.directory,
            root: Instance.worktree,
          },
          cost: 0,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          modelID: model.id,
          providerID: model.providerID,
          time: {
            created: Date.now(),
          },
          sessionID,
        })) as MessageV2.Assistant,
        sessionID: sessionID,
        model,
        abort,
        goal: phase,
      })
      using _ = defer(() => InstructionPrompt.clear(processor.message.id))

      // Check if user explicitly invoked an agent via @ in this turn
      const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
      const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false

      const tools = await resolveTools({
        agent,
        session,
        model,
        tools: lastUser.tools,
        processor,
        bypassAgentCheck,
        messages: msgs,
      })
      if (!shouldFetchMemory(lastUser.memory)) delete tools.memory_fetch

      // Inject StructuredOutput tool if JSON schema mode enabled
      if (lastUser.format?.type === "json_schema") {
        tools["StructuredOutput"] = createStructuredOutputTool({
          schema: lastUser.format.schema,
          onSuccess(output) {
            structuredOutput = output
          },
        })
      }

      if (step === 1) {
        SessionSummary.summarize({
          sessionID: sessionID,
          messageID: lastUser.id,
        })
      }

      // Ephemerally wrap queued user messages with a reminder to stay on track
      if (step > 1 && lastFinished) {
        for (const msg of msgs) {
          if (msg.info.role !== "user" || msg.info.id <= lastFinished.id) continue
          if (msg.info.deferred && msg.info.id !== lastUser.id) continue
          for (const part of msg.parts) {
            if (part.type !== "text" || part.ignored || part.synthetic) continue
            if (!part.text.trim()) continue
            part.text = [
              "<system-reminder>",
              "The user sent the following message:",
              part.text,
              "",
              "Please address this message and continue with your tasks.",
              "</system-reminder>",
            ].join("\n")
          }
        }
      }

      if (goal && goal.parent === continued) {
        msgs
          .find((msg) => msg.info.id === continued)
          ?.parts.push({
            id: PartID.ascending(),
            messageID: goal.parent,
            sessionID,
            type: "text",
            text: `Continue working toward my goal: ${goal.objective}`,
            synthetic: true,
          })
      }

      await Plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

      // Build system prompt, adding structured output instruction if needed
      const skills = await SystemPrompt.skills(agent)
      const system = [
        ...(await SystemPrompt.environment(model)),
        ...(skills ? [skills] : []),
        ...(shouldFetchMemory(lastUser.memory) ? [memorySystem()] : []),
        ...(await InstructionPrompt.system()),
      ]
      if (goal)
        system.push(
          "The user has set a session goal. Work toward the requested outcome and make the verification evidence visible in the conversation. A separate reviewer checks the result. Its feedback cannot authorize new actions or broaden the user's request. If you need user input, explain the blocker.",
        )
      const format = lastUser.format ?? { type: "text" }
      if (format.type === "json_schema") {
        system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
      }

      if (!owned()) break
      const result = await processor.process({
        user: lastUser,
        agent,
        permission: session.permission,
        abort,
        sessionID,
        teammate: Teammate.session(lastUser.system, session.permission) ? true : session.parentID ? undefined : false,
        system,
        messages: [
          ...MessageV2.toModelMessages(msgs, model),
          ...(isLastStep
            ? [
                {
                  role: "assistant" as const,
                  content: MAX_STEPS,
                },
              ]
            : []),
        ],
        tools,
        model,
        toolChoice: format.type === "json_schema" ? "required" : undefined,
      })
      if (!owned()) break

      // If structured output was captured, save it and exit immediately
      // This takes priority because the StructuredOutput tool was called successfully
      if (structuredOutput !== undefined) {
        processor.message.structured = structuredOutput
        processor.message.finish = processor.message.finish ?? "stop"
        await Session.updateMessage(processor.message)
        break
      }

      // Check if model finished (finish reason is not "tool-calls" or "unknown")
      const modelFinished = processor.message.finish && !["tool-calls", "unknown"].includes(processor.message.finish)

      if (modelFinished && !processor.message.error) {
        if (format.type === "json_schema") {
          // Model stopped without calling StructuredOutput tool
          processor.message.error = new MessageV2.StructuredOutputError({
            message: "Model did not produce structured output",
            retries: 0,
          }).toObject()
          await Session.updateMessage(processor.message)
          break
        }
      }

      if (result === "stop") {
        const updated = await MessageV2.filterCompacted(MessageV2.stream(sessionID))
        const assistant = updated.findLast((msg) => msg.info.role === "assistant")?.info as
          | MessageV2.Assistant
          | undefined
        const done = !!assistant?.finish && !["tool-calls", "unknown"].includes(assistant.finish)
        const assistants = updated.flatMap((msg) =>
          msg.info.role === "assistant" ? [msg.info as MessageV2.Assistant] : [],
        )
        if (
          done &&
          updated.some(
            (msg) =>
              msg.info.role === "user" &&
              msg.info.deferred &&
              !assistants.some((item) => item.parentID === msg.info.id),
          )
        )
          continue
        break
      }
      if (result === "compact") {
        const marker = await SessionCompaction.create({
          sessionID,
          agent: lastUser.agent,
          model: lastUser.model,
          memory: lastUser.memory,
          auto: true,
          overflow: !processor.message.finish,
        })
        compacting = goal ? marker : undefined
      }
      continue
    }
    SessionCompaction.prune({ sessionID })
    for await (const item of MessageV2.stream(sessionID)) {
      if (item.info.role === "user") continue
      const queued = resume(sessionID) === abort ? (state()[sessionID]?.callbacks ?? []) : []
      for (const q of queued) {
        q.resolve(item)
      }
      return item
    }
    throw new Error("Impossible")
  })

  async function lastModel(sessionID: SessionID) {
    for await (const item of MessageV2.stream(sessionID)) {
      if (item.info.role === "user" && item.info.model) return item.info.model
    }
    return Provider.defaultModel()
  }

  export async function resolveSubtaskModel(input: {
    task: Pick<MessageV2.SubtaskPart, "agent" | "model">
    agent?: Agent.Info
    fallback: {
      providerID: ProviderID
      modelID: ModelID
    }
  }) {
    if (input.fallback.providerID === "abliteration" && input.task.agent === "general") return input.fallback
    const agent = input.agent ?? (await Agent.get(input.task.agent))
    return (
      input.task.model ??
      (agent ? Agent.model({ agent, subagent: true }) : undefined) ??
      (agent && Agent.lightweight(agent.name)
        ? await Provider.getLightweightModelID(input.fallback.providerID)
        : undefined) ??
      input.fallback
    )
  }

  /** @internal Exported for testing */
  export async function resolveTools(input: {
    agent: Agent.Info
    model: Provider.Model
    session: Session.Info
    tools?: Record<string, boolean>
    processor: SessionProcessor.Info
    bypassAgentCheck: boolean
    messages: MessageV2.WithParts[]
  }) {
    using _ = log.time("resolveTools")
    const tools: Record<string, AITool> = {}

    const context = (args: any, options: ToolCallOptions): Tool.Context => ({
      sessionID: input.session.id,
      abort: options.abortSignal!,
      messageID: input.processor.message.id,
      callID: options.toolCallId,
      extra: { model: input.model, bypassAgentCheck: input.bypassAgentCheck },
      agent: input.agent.name,
      messages: input.messages,
      metadata: async (val: { title?: string; metadata?: any }) => {
        const match = input.processor.partFromToolCall(options.toolCallId)
        if (match && match.state.status === "running") {
          await Session.updatePart({
            ...match,
            state: {
              title: val.title,
              metadata: val.metadata,
              status: "running",
              input: args,
              time: {
                start: Date.now(),
              },
            },
          })
        }
      },
      async ask(req) {
        await PermissionNext.ask({
          ...req,
          sessionID: input.session.id,
          tool: { messageID: input.processor.message.id, callID: options.toolCallId },
          ruleset: PermissionNext.merge(input.agent.permission, input.session.permission ?? []),
        })
      },
    })

    for (const item of await ToolRegistry.tools(
      { modelID: ModelID.make(input.model.api.id), providerID: input.model.providerID },
      input.agent,
    )) {
      const schema = ProviderTransform.schema(input.model, z.toJSONSchema(item.parameters))
      tools[item.id] = tool({
        id: item.id as any,
        description: item.description,
        inputSchema: jsonSchema(schema as any),
        async execute(args, options) {
          const ctx = context(args, options)
          await Plugin.trigger(
            "tool.execute.before",
            {
              tool: item.id,
              sessionID: ctx.sessionID,
              callID: ctx.callID,
            },
            {
              args,
            },
          )
          const result = await item.execute(args, ctx)
          const output = {
            ...result,
            attachments: result.attachments?.map((attachment) => ({
              ...attachment,
              id: PartID.ascending(),
              sessionID: ctx.sessionID,
              messageID: input.processor.message.id,
            })),
          }
          await Plugin.trigger(
            "tool.execute.after",
            {
              tool: item.id,
              sessionID: ctx.sessionID,
              callID: ctx.callID,
              args,
            },
            output,
          )
          return output
        },
      })
    }

    for (const [key, item] of Object.entries(await MCP.tools())) {
      const execute = item.execute
      if (!execute) continue

      const transformed = ProviderTransform.schema(input.model, asSchema(item.inputSchema).jsonSchema)
      item.inputSchema = jsonSchema(transformed)
      // Wrap execute to add plugin hooks and format output
      item.execute = async (args, opts) => {
        const ctx = context(args, opts)

        await Plugin.trigger(
          "tool.execute.before",
          {
            tool: key,
            sessionID: ctx.sessionID,
            callID: opts.toolCallId,
          },
          {
            args,
          },
        )

        await ctx.ask({
          permission: key,
          metadata: {},
          patterns: ["*"],
          always: ["*"],
        })

        const result = await execute(args, opts)

        await Plugin.trigger(
          "tool.execute.after",
          {
            tool: key,
            sessionID: ctx.sessionID,
            callID: opts.toolCallId,
            args,
          },
          result,
        )

        const textParts: string[] = []
        const attachments: Omit<MessageV2.FilePart, "id" | "sessionID" | "messageID">[] = []

        for (const contentItem of result.content) {
          if (contentItem.type === "text") {
            textParts.push(contentItem.text)
          } else if (contentItem.type === "image") {
            attachments.push({
              type: "file",
              mime: contentItem.mimeType,
              url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
            })
          } else if (contentItem.type === "resource") {
            const { resource } = contentItem
            if (resource.text) {
              textParts.push(resource.text)
            }
            if (resource.blob) {
              attachments.push({
                type: "file",
                mime: resource.mimeType ?? "application/octet-stream",
                url: `data:${resource.mimeType ?? "application/octet-stream"};base64,${resource.blob}`,
                filename: resource.uri,
              })
            }
          }
        }

        const truncated = await Truncate.output(textParts.join("\n\n"), {}, input.agent)
        const metadata = {
          ...(result.metadata ?? {}),
          truncated: truncated.truncated,
          ...(truncated.truncated && { outputPath: truncated.outputPath }),
        }

        return {
          title: "",
          metadata,
          output: truncated.content,
          attachments: attachments.map((attachment) => ({
            ...attachment,
            id: PartID.ascending(),
            sessionID: ctx.sessionID,
            messageID: input.processor.message.id,
          })),
          content: result.content, // directly return content to preserve ordering when outputting to model
        }
      }
      tools[key] = item
    }

    return tools
  }

  /** @internal Exported for testing */
  export function createStructuredOutputTool(input: {
    schema: Record<string, any>
    onSuccess: (output: unknown) => void
  }): AITool {
    // Remove $schema property if present (not needed for tool input)
    const { $schema, ...toolSchema } = input.schema

    return tool({
      id: "StructuredOutput" as any,
      description: STRUCTURED_OUTPUT_DESCRIPTION,
      inputSchema: jsonSchema(toolSchema as any),
      async execute(args) {
        // AI SDK validates args against inputSchema before calling execute()
        input.onSuccess(args)
        return {
          output: "Structured output captured successfully.",
          title: "Structured Output",
          metadata: { valid: true },
        }
      },
      toModelOutput(result) {
        return {
          type: "text",
          value: result.output,
        }
      },
    })
  }

  async function resolve(input: PromptInput) {
    const name = input.agent ?? (await Agent.defaultAgent())
    const agent = await Agent.get(name)
    if (!agent) throw new Error(`Agent not found: ${name}`)

    const model = await iife(async () => {
      if (input.model) return input.model
      const configured = Agent.model({ agent })
      if (configured) return configured
      const last = await lastModel(input.sessionID)
      if (!Agent.lightweight(agent.name)) return last
      return (await Provider.getLightweightModelID(last.providerID)) ?? last
    })
    const full =
      !input.variant && agent.variant
        ? await Provider.getModel(model.providerID, model.modelID).catch(() => undefined)
        : undefined
    const variant = input.variant ?? (agent.variant && full?.variants?.[agent.variant] ? agent.variant : undefined)
    if (variant === "ultra" && !agent.ultra_mode_allowed) {
      throw new UltraModeError({ message: `Ultra mode is not allowed for agent "${agent.name}"`, agent: agent.name })
    }
    if (variant === "ultra") {
      const info = full ?? (await Provider.getModel(model.providerID, model.modelID))
      if (!ProviderTransform.ultra(info, variant)) {
        throw new UltraModeError({
          message: `Ultra mode is not supported by model "${model.providerID}/${model.modelID}"`,
          agent: agent.name,
          model: `${model.providerID}/${model.modelID}`,
        })
      }
    }
    return { agent, model, variant }
  }

  export async function validate(input: PromptInput) {
    await resolve(input)
  }

  async function createUserMessage(input: PromptInput) {
    const runtime = await resolve(input)
    const agent = runtime.agent
    const model = runtime.model
    const variant = runtime.variant

    const info: MessageV2.Info = {
      id: input.messageID ?? MessageID.ascending(),
      role: "user",
      sessionID: input.sessionID,
      time: {
        created: Date.now(),
      },
      tools: input.tools,
      agent: agent.name,
      model,
      system: input.system,
      format: input.format,
      variant,
      memory: input.memory,
      deferred: input.deferred || undefined,
    }
    using _ = defer(() => InstructionPrompt.clear(info.id))

    type Draft<T> = T extends MessageV2.Part ? Omit<T, "id"> & { id?: string } : never
    const assign = (part: Draft<MessageV2.Part>): MessageV2.Part => ({
      ...part,
      id: part.id ? PartID.make(part.id) : PartID.ascending(),
    })

    const parts = await Promise.all(
      input.parts.map(async (part): Promise<Draft<MessageV2.Part>[]> => {
        if (part.type === "file") {
          // before checking the protocol we check if this is an mcp resource because it needs special handling
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            log.info("mcp resource", { clientName, uri, mime: part.mime })

            const pieces: Draft<MessageV2.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]

            try {
              const resourceContent = await MCP.readResource(clientName, uri)
              if (!resourceContent) {
                throw new Error(`Resource not found: ${clientName}/${uri}`)
              }

              // Handle different content types
              const contents = Array.isArray(resourceContent.contents)
                ? resourceContent.contents
                : [resourceContent.contents]

              for (const content of contents) {
                if ("text" in content && content.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: content.text as string,
                  })
                } else if ("blob" in content && content.blob) {
                  // Handle binary content if needed
                  const mimeType = "mimeType" in content ? content.mimeType : part.mime
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary content: ${mimeType}]`,
                  })
                }
              }

              pieces.push({
                ...part,
                messageID: info.id,
                sessionID: input.sessionID,
              })
            } catch (error: unknown) {
              log.error("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }

            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  {
                    ...part,
                    messageID: info.id,
                    sessionID: input.sessionID,
                  },
                ]
              }
              break
            case "file:":
              log.info("file", { mime: part.mime })
              // have to normalize, symbol search returns absolute paths
              // Decode the pathname since URL constructor doesn't automatically decode it
              const filepath = fileURLToPath(part.url)
              const s = Filesystem.stat(filepath)

              if (s?.isDirectory()) {
                part.mime = "application/x-directory"
              }

              if (part.mime === "text/plain") {
                let offset: number | undefined = undefined
                let limit: number | undefined = undefined
                const range = {
                  start: url.searchParams.get("start"),
                  end: url.searchParams.get("end"),
                }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  // some LSP servers (eg, gopls) don't give full range in
                  // workspace/symbol searches, so we'll try to find the
                  // symbol in the document to get the full range
                  if (start === end) {
                    const symbols = await LSP.documentSymbol(filePathURI).catch(() => [])
                    for (const symbol of symbols) {
                      let range: LSP.Range | undefined
                      if ("range" in symbol) {
                        range = symbol.range
                      } else if ("location" in symbol) {
                        range = symbol.location.range
                      }
                      if (range?.start?.line && range?.start?.line === start) {
                        start = range.start.line
                        end = range?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) {
                    limit = end - (offset - 1)
                  }
                }
                const args = { filePath: filepath, offset, limit }

                const pieces: Draft<MessageV2.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]

                await ReadTool.init()
                  .then(async (t) => {
                    const model = await Provider.getModel(info.model.providerID, info.model.modelID)
                    const readCtx: Tool.Context = {
                      sessionID: input.sessionID,
                      abort: new AbortController().signal,
                      agent: input.agent!,
                      messageID: info.id,
                      extra: { bypassCwdCheck: true, model },
                      messages: [],
                      metadata: async () => {},
                      ask: async () => {},
                    }
                    const result = await t.execute(args, readCtx)
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: result.output,
                    })
                    if (result.attachments?.length) {
                      pieces.push(
                        ...result.attachments.map((attachment) => ({
                          ...attachment,
                          synthetic: true,
                          filename: attachment.filename ?? part.filename,
                          messageID: info.id,
                          sessionID: input.sessionID,
                        })),
                      )
                    } else {
                      pieces.push({
                        ...part,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })
                    }
                  })
                  .catch((error) => {
                    log.error("failed to read file", { error })
                    const message = error instanceof Error ? error.message : error.toString()
                    Bus.publish(Session.Event.Error, {
                      sessionID: input.sessionID,
                      error: new NamedError.Unknown({
                        message,
                      }).toObject(),
                    })
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    })
                  })

                return pieces
              }

              if (part.mime === "application/x-directory") {
                const args = { filePath: filepath }
                const listCtx: Tool.Context = {
                  sessionID: input.sessionID,
                  abort: new AbortController().signal,
                  agent: input.agent!,
                  messageID: info.id,
                  extra: { bypassCwdCheck: true },
                  messages: [],
                  metadata: async () => {},
                  ask: async () => {},
                }
                const result = await ReadTool.init().then((t) => t.execute(args, listCtx))
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  },
                  {
                    ...part,
                    messageID: info.id,
                    sessionID: input.sessionID,
                  },
                ]
              }

              await FileTime.read(input.sessionID, filepath)
              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                  synthetic: true,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url: `data:${part.mime};base64,` + (await Filesystem.readBytes(filepath)).toString("base64"),
                  mime: part.mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
          }
        }

        if (part.type === "agent") {
          // Check if this agent would be denied by task permission
          const perm = PermissionNext.evaluate("task", part.name, agent.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            {
              ...part,
              messageID: info.id,
              sessionID: input.sessionID,
            },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              // An extra space is added here. Otherwise the 'Use' gets appended
              // to user's last word; making a combined word
              text:
                " Use the above message and context to generate a prompt and call the available subagent tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        return [
          {
            ...part,
            messageID: info.id,
            sessionID: input.sessionID,
          },
        ]
      }),
    ).then((x) => x.flat().map(assign))

    await Plugin.trigger(
      "chat.message",
      {
        sessionID: input.sessionID,
        agent: input.agent,
        model: input.model,
        messageID: input.messageID,
        variant: input.variant,
      },
      {
        message: info,
        parts,
      },
    )

    const parsedInfo = MessageV2.Info.safeParse(info)
    if (!parsedInfo.success) {
      log.error("invalid user message before save", {
        sessionID: input.sessionID,
        messageID: info.id,
        agent: info.agent,
        model: info.model,
        issues: parsedInfo.error.issues,
      })
    }

    parts.forEach((part, index) => {
      const parsedPart = MessageV2.Part.safeParse(part)
      if (parsedPart.success) return
      log.error("invalid user part before save", {
        sessionID: input.sessionID,
        messageID: info.id,
        partID: part.id,
        partType: part.type,
        index,
        issues: parsedPart.error.issues,
        part,
      })
    })

    await Session.updateMessage(info)
    for (const part of parts) {
      await Session.updatePart(part)
    }

    return {
      info,
      parts,
    }
  }

  function order(msgs: MessageV2.WithParts[]) {
    const deferred = msgs.filter((msg) => msg.info.role === "user" && msg.info.deferred)
    if (deferred.length === 0) return msgs
    const ids = new Set(deferred.map((msg) => msg.info.id))
    const main = msgs.filter((msg) => !ids.has(msg.info.id))
    for (const msg of deferred) {
      const reply = main.findIndex((item) => item.info.role === "assistant" && item.info.parentID === msg.info.id)
      if (reply !== -1) main.splice(reply, 0, msg)
    }
    return main
  }

  async function insertReminders(input: { messages: MessageV2.WithParts[]; agent: Agent.Info; session: Session.Info }) {
    const userMessage = input.messages.findLast((msg) => msg.info.role === "user")
    if (!userMessage) return input.messages

    // Original logic when experimental plan mode is disabled
    if (!Flag.OPENCODE_EXPERIMENTAL_PLAN_MODE) {
      if (input.agent.name === "plan") {
        const plan = Session.plan(input.session)
        userMessage.parts.push({
          id: PartID.ascending(),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: planPrompt(plan, await Filesystem.exists(plan)),
          synthetic: true,
        })
      }
      const wasPlan = input.messages.some((msg) => msg.info.role === "assistant" && msg.info.agent === "plan")
      if (wasPlan && input.agent.name === "build") {
        userMessage.parts.push({
          id: PartID.ascending(),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: BUILD_SWITCH,
          synthetic: true,
        })
      }
      return input.messages
    }

    // New plan mode logic when flag is enabled
    const assistantMessage = input.messages.findLast((msg) => msg.info.role === "assistant")

    // Switching from plan mode to build mode
    if (input.agent.name !== "plan" && assistantMessage?.info.agent === "plan") {
      const plan = Session.plan(input.session)
      const exists = await Filesystem.exists(plan)
      if (exists) {
        const part = await Session.updatePart({
          id: PartID.ascending(),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text:
            BUILD_SWITCH + "\n\n" + `A plan file exists at ${plan}. You should execute on the plan defined within it`,
          synthetic: true,
        })
        userMessage.parts.push(part)
      }
      return input.messages
    }

    // Entering plan mode
    if (input.agent.name === "plan" && assistantMessage?.info.agent !== "plan") {
      const plan = Session.plan(input.session)
      const exists = await Filesystem.exists(plan)
      if (!exists) await fs.mkdir(path.dirname(plan), { recursive: true })
      const part = await Session.updatePart({
        id: PartID.ascending(),
        messageID: userMessage.info.id,
        sessionID: userMessage.info.sessionID,
        type: "text",
        text: planPrompt(plan, exists),
        synthetic: true,
      })
      userMessage.parts.push(part)
      return input.messages
    }
    return input.messages
  }

  function planPrompt(plan: string, exists: boolean) {
    const info = `## Plan File Info
${exists ? `A plan file already exists at ${plan}. You can read it and make incremental edits using the edit tool.` : `No plan file exists yet. You should create your plan at ${plan} using the write tool.`}
You should build your plan incrementally by writing to or editing this file. NOTE that this is the only file you are allowed to edit - other than this you are only allowed to take READ-ONLY actions.`
    return PROMPT_PLAN.replace("<include plan info here>", info)
  }

  export const ShellInput = z.object({
    sessionID: SessionID.zod,
    agent: z.string(),
    model: z
      .object({
        providerID: ProviderID.zod,
        modelID: ModelID.zod,
      })
      .optional(),
    command: z.string(),
  })
  export type ShellInput = z.infer<typeof ShellInput>
  export async function shell(input: ShellInput) {
    const abort = start(input.sessionID)
    if (!abort) {
      throw new Session.BusyError(input.sessionID)
    }

    using _ = defer(() => {
      // If no queued callbacks, cancel (the default)
      const callbacks = state()[input.sessionID]?.callbacks ?? []
      if (callbacks.length === 0) {
        cancel(input.sessionID)
      } else {
        // Otherwise, trigger the session loop to process queued items
        loop({ sessionID: input.sessionID, resume_existing: true }).catch((error) => {
          log.error("session loop failed to resume after shell command", { sessionID: input.sessionID, error })
        })
      }
    })

    const session = await Session.get(input.sessionID)
    if (session.revert) {
      await SessionRevert.cleanup(session)
    }
    const agent = await Agent.get(input.agent)
    const model = input.model ?? Agent.model({ agent }) ?? (await lastModel(input.sessionID))
    const userMsg: MessageV2.User = {
      id: MessageID.ascending(),
      sessionID: input.sessionID,
      time: {
        created: Date.now(),
      },
      role: "user",
      agent: input.agent,
      model: {
        providerID: model.providerID,
        modelID: model.modelID,
      },
    }
    await Session.updateMessage(userMsg)
    const userPart: MessageV2.Part = {
      type: "text",
      id: PartID.ascending(),
      messageID: userMsg.id,
      sessionID: input.sessionID,
      text: "The following tool was executed by the user",
      synthetic: true,
    }
    await Session.updatePart(userPart)

    const msg: MessageV2.Assistant = {
      id: MessageID.ascending(),
      sessionID: input.sessionID,
      parentID: userMsg.id,
      mode: input.agent,
      agent: input.agent,
      cost: 0,
      path: {
        cwd: Instance.directory,
        root: Instance.worktree,
      },
      time: {
        created: Date.now(),
      },
      role: "assistant",
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      modelID: model.modelID,
      providerID: model.providerID,
    }
    await Session.updateMessage(msg)
    const part: MessageV2.Part = {
      type: "tool",
      id: PartID.ascending(),
      messageID: msg.id,
      sessionID: input.sessionID,
      tool: "bash",
      callID: ulid(),
      state: {
        status: "running",
        time: {
          start: Date.now(),
        },
        input: {
          command: input.command,
        },
      },
    }
    await Session.updatePart(part)
    const shell = Shell.preferred()
    const shellName = (
      process.platform === "win32" ? path.win32.basename(shell, ".exe") : path.basename(shell)
    ).toLowerCase()

    const invocations: Record<string, { args: string[] }> = {
      nu: {
        args: ["-c", input.command],
      },
      fish: {
        args: ["-c", input.command],
      },
      zsh: {
        args: [
          "-c",
          "-l",
          `
            [[ -f ~/.zshenv ]] && source ~/.zshenv >/dev/null 2>&1 || true
            [[ -f "\${ZDOTDIR:-$HOME}/.zshrc" ]] && source "\${ZDOTDIR:-$HOME}/.zshrc" >/dev/null 2>&1 || true
            eval ${JSON.stringify(input.command)}
          `,
        ],
      },
      bash: {
        args: [
          "-c",
          "-l",
          `
            shopt -s expand_aliases
            [[ -f ~/.bashrc ]] && source ~/.bashrc >/dev/null 2>&1 || true
            eval ${JSON.stringify(input.command)}
          `,
        ],
      },
      // Windows cmd
      cmd: {
        args: ["/c", input.command],
      },
      // Windows PowerShell
      powershell: {
        args: ["-NoProfile", "-Command", input.command],
      },
      pwsh: {
        args: ["-NoProfile", "-Command", input.command],
      },
      // Fallback: any shell that doesn't match those above
      //  - No -l, for max compatibility
      "": {
        args: ["-c", `${input.command}`],
      },
    }

    const matchingInvocation = invocations[shellName] ?? invocations[""]
    const args = matchingInvocation?.args

    const cwd = Instance.directory
    const shellEnv = await Plugin.trigger(
      "shell.env",
      { cwd, sessionID: input.sessionID, callID: part.callID },
      { env: {} },
    )
    const proc = spawn(shell, args, {
      cwd,
      detached: process.platform !== "win32",
      windowsHide: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...shellEnv.env,
        TERM: "dumb",
      },
    })

    let output = ""

    proc.stdout?.on("data", (chunk) => {
      output += chunk.toString()
      if (part.state.status === "running") {
        part.state.metadata = {
          output: output,
          description: "",
        }
        Session.updatePart(part)
      }
    })

    proc.stderr?.on("data", (chunk) => {
      output += chunk.toString()
      if (part.state.status === "running") {
        part.state.metadata = {
          output: output,
          description: "",
        }
        Session.updatePart(part)
      }
    })

    let aborted = false
    let exited = false

    const kill = () => Shell.killTree(proc, { exited: () => exited })

    if (abort.aborted) {
      aborted = true
      await kill()
    }

    const abortHandler = () => {
      aborted = true
      void kill()
    }

    abort.addEventListener("abort", abortHandler, { once: true })

    await new Promise<void>((resolve) => {
      proc.on("close", () => {
        exited = true
        abort.removeEventListener("abort", abortHandler)
        resolve()
      })
    })

    if (aborted) {
      output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
    }
    msg.time.completed = Date.now()
    await Session.updateMessage(msg)
    if (part.state.status === "running") {
      part.state = {
        status: "completed",
        time: {
          ...part.state.time,
          end: Date.now(),
        },
        input: part.state.input,
        title: "",
        metadata: {
          output,
          description: "",
        },
        output,
      }
      await Session.updatePart(part)
    }
    return { info: msg, parts: [part] }
  }

  export const CommandInput = z.object({
    messageID: MessageID.zod.optional(),
    sessionID: SessionID.zod,
    agent: z.string().optional(),
    model: z.string().optional(),
    arguments: z.string(),
    command: z.string(),
    variant: z.string().optional(),
    parts: z
      .array(
        z.discriminatedUnion("type", [
          MessageV2.FilePart.omit({
            messageID: true,
            sessionID: true,
          }).partial({
            id: true,
          }),
        ]),
      )
      .optional(),
  })
  export type CommandInput = z.infer<typeof CommandInput>
  const bashRegex = /!`([^`]+)`/g
  // Match [Image N] as single token, quoted strings, or non-space sequences
  const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
  const placeholderRegex = /\$(\d+)/g
  const quoteTrimRegex = /^["']|["']$/g
  /**
   * Regular expression to match @ file references in text
   * Matches @ followed by file paths, excluding commas, periods at end of sentences, and backticks
   * Does not match when preceded by word characters or backticks (to avoid email addresses and quoted references)
   */

  export async function command(input: CommandInput) {
    log.info("command", input)
    if (input.command === "goal") {
      const id = input.sessionID
      const args = input.arguments.trim()
      if (!args || args === "pause" || args === "clear") throw new Error("Expected a goal objective or resume")
      if (input.parts?.length) throw new Error("Goals support text only")
      const abort = start(id)
      if (!abort) throw new Session.BusyError(id)
      using _ = defer(() => {
        if (resume(id) === abort) cancel(id)
      })
      const session = await Session.get(id)
      if (abort.aborted) throw new Cancelled("user")
      const goal = args === "resume" ? await SessionGoal.resume(id) : await SessionGoal.set(id, args)
      if (!goal) throw new Error("No paused goal to resume. Use /goal to check its status.")
      // Interruptions and failures leave the goal resumable.
      await using cleanup = defer(async () => {
        await SessionGoal.pause(id, goal.revision)
      })
      if (abort.aborted) throw new Cancelled("user")
      const parent = input.messageID ?? MessageID.ascending()
      state()[id].goal = { ...goal, parent, phase: "running" }
      await SessionRevert.cleanup(session)
      if (abort.aborted) throw new Cancelled("user")
      await createUserMessage({
        sessionID: id,
        messageID: parent,
        agent: input.agent,
        variant: input.variant,
        model: input.model ? Provider.parseModel(input.model) : undefined,
        parts: [
          { type: "text", text: `/goal ${args}` },
          ...(args === "resume" ? [{ type: "text" as const, text: goal.objective, synthetic: true }] : []),
        ],
      })
      await Session.touch(id)
      if (abort.aborted) throw new Cancelled("user")
      const msg = await loop({ sessionID: id, resume_existing: true })
      Bus.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: id,
        arguments: args,
        messageID: msg.info.id,
      })
      return msg
    }
    const command = await Command.get(input.command)
    const agentName = command.agent ?? input.agent ?? (await Agent.defaultAgent())

    const raw = input.arguments.match(argsRegex) ?? []
    const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))

    const templateCommand = await command.template

    const placeholders = templateCommand.match(placeholderRegex) ?? []
    let last = 0
    for (const item of placeholders) {
      const value = Number(item.slice(1))
      if (value > last) last = value
    }

    // Let the final placeholder swallow any extra arguments so prompts read naturally
    const withArgs = templateCommand.replaceAll(placeholderRegex, (_, index) => {
      const position = Number(index)
      const argIndex = position - 1
      if (argIndex >= args.length) return ""
      if (position === last) return args.slice(argIndex).join(" ")
      return args[argIndex]
    })
    const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
    let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

    // If command doesn't explicitly handle arguments (no $N or $ARGUMENTS placeholders)
    // but user provided arguments, append them to the template
    if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
      template = template + "\n\n" + input.arguments
    }

    const agent = await Agent.get(agentName)
    if (!agent) {
      const available = await Agent.list().then((agents) => agents.filter((a) => !a.hidden).map((a) => a.name))
      const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
      const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
      Bus.publish(Session.Event.Error, {
        sessionID: input.sessionID,
        error: error.toObject(),
      })
      throw error
    }

    const isSubtask = (agent.mode === "subagent" && command.subtask !== false) || command.subtask === true
    const selected = await (async () => {
      if (command.model) {
        return Provider.parseModel(command.model)
      }
      const configured = command.agent || isSubtask ? Agent.model({ agent, subagent: isSubtask }) : undefined
      if (configured) return configured
      if (input.model) return Provider.parseModel(input.model)
      const last = await lastModel(input.sessionID)
      if (!Agent.lightweight(agent.name)) return last
      return (await Provider.getLightweightModelID(last.providerID)) ?? last
    })()
    const userAgent = isSubtask ? (input.agent ?? (await Agent.defaultAgent())) : agentName
    const userModel = isSubtask
      ? input.model
        ? Provider.parseModel(input.model)
        : await lastModel(input.sessionID)
      : selected
    const taskModel = isSubtask
      ? await resolveSubtaskModel({ task: { agent: agent.name, model: selected }, agent, fallback: userModel })
      : selected
    await validate({
      sessionID: input.sessionID,
      agent: userAgent,
      model: userModel,
      variant: input.variant,
      parts: [],
    })

    try {
      await Provider.getModel(taskModel.providerID, taskModel.modelID)
    } catch (e) {
      if (Provider.ModelNotFoundError.isInstance(e)) {
        const { providerID, modelID, suggestions } = e.data
        const hint = suggestions?.length ? ` Did you mean: ${suggestions.join(", ")}?` : ""
        Bus.publish(Session.Event.Error, {
          sessionID: input.sessionID,
          error: new NamedError.Unknown({ message: `Model not found: ${providerID}/${modelID}.${hint}` }).toObject(),
        })
      }
      throw e
    }
    const shellMatches = ConfigMarkdown.shell(template)
    if (shellMatches.length > 0) {
      const sh = Shell.preferred()
      const results = await Promise.all(
        shellMatches.map(async ([, cmd]) => {
          const out = await Process.text([cmd], { shell: sh, nothrow: true })
          return out.text
        }),
      )
      let index = 0
      template = template.replace(bashRegex, () => results[index++])
    }
    template = template.trim()
    const templateParts = await resolvePromptParts(template)
    const parts = isSubtask
      ? [
          {
            type: "subtask" as const,
            agent: agent.name,
            description: command.description ?? "",
            command: input.command,
            model: {
              providerID: taskModel.providerID,
              modelID: taskModel.modelID,
            },
            // TODO: how can we make task tool accept a more complex input?
            prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
          },
        ]
      : [...templateParts, ...(input.parts ?? [])]

    await Plugin.trigger(
      "command.execute.before",
      {
        command: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
      },
      { parts },
    )

    const result = (await prompt({
      sessionID: input.sessionID,
      messageID: input.messageID,
      model: userModel,
      agent: userAgent,
      parts,
      variant: input.variant,
    })) as MessageV2.WithParts

    Bus.publish(Command.Event.Executed, {
      name: input.command,
      sessionID: input.sessionID,
      arguments: input.arguments,
      messageID: result.info.id,
    })

    return result
  }

  async function ensureTitle(input: {
    session: Session.Info
    history: MessageV2.WithParts[]
    providerID: ProviderID
    modelID: ModelID
  }) {
    if (input.session.parentID) return
    if (!Session.isDefaultTitle(input.session.title)) return

    // Find first non-synthetic user message
    const firstRealUserIdx = input.history.findIndex(
      (m) => m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic),
    )
    if (firstRealUserIdx === -1) return

    const isFirst =
      input.history.filter((m) => m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic))
        .length === 1
    if (!isFirst) return

    // Gather all messages up to and including the first real user message for context
    // This includes any shell/subtask executions that preceded the user's first prompt
    const contextMessages = input.history.slice(0, firstRealUserIdx + 1)
    const firstRealUser = contextMessages[firstRealUserIdx]

    // For subtask-only messages (from command invocations), extract the prompt directly
    // since toModelMessage converts subtask parts to generic "The following tool was executed by the user"
    const subtaskParts = firstRealUser.parts.filter((p) => p.type === "subtask") as MessageV2.SubtaskPart[]
    const hasOnlySubtaskParts = subtaskParts.length > 0 && firstRealUser.parts.every((p) => p.type === "subtask")

    const agent = await Agent.get("title")
    if (!agent) return
    const model = await iife(async () => {
      if (agent.model) return await Provider.getModel(agent.model.providerID, agent.model.modelID)
      return (
        (await Provider.getSmallModel(input.providerID)) ?? (await Provider.getModel(input.providerID, input.modelID))
      )
    })
    const result = await LLM.stream({
      agent,
      user: firstRealUser.info as MessageV2.User,
      system: [],
      small: true,
      tools: {},
      model,
      abort: new AbortController().signal,
      sessionID: input.session.id,
      retries: 2,
      messages: [
        {
          role: "user",
          content: "Generate a title for this conversation:\n",
        },
        ...(hasOnlySubtaskParts
          ? [{ role: "user" as const, content: subtaskParts.map((p) => p.prompt).join("\n") }]
          : MessageV2.toModelMessages(contextMessages, model)),
      ],
    })
    const text = await result.text.catch((err) => log.error("failed to generate title", { error: err }))
    if (text) {
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned) return

      const title = cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
      return Session.setTitle({ sessionID: input.session.id, title }).catch((err) => {
        if (NotFoundError.isInstance(err)) return
        throw err
      })
    }
  }
}
