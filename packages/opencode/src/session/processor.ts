import { MessageV2 } from "./message-v2"
import stripAnsi from "strip-ansi"
import { Log } from "@/util/log"
import { Session } from "."
import { Agent } from "@/agent/agent"
import { Snapshot } from "@/snapshot"
import { SessionSummary } from "./summary"
import { Bus } from "@/bus"
import { SessionRetry } from "./retry"
import { SessionStatus } from "./status"
import { Plugin } from "@/plugin"
import type { Provider } from "@/provider/provider"
import { LLM } from "./llm"
import { Config } from "@/config/config"
import { SessionCompaction } from "./compaction"
import { PermissionNext } from "@/permission"
import { Question } from "@/question"
import { PartID } from "./schema"
import type { SessionID, MessageID } from "./schema"
import { nativeResult } from "./native-result"
import { NativeImage } from "./native-image"

export namespace SessionProcessor {
  const DOOM_LOOP_THRESHOLD = 3
  const EMPTY_RESPONSE_MAX_RETRIES = 2
  const log = Log.create({ service: "session.processor" })

  export type Info = Awaited<ReturnType<typeof create>>
  export type Result = Awaited<ReturnType<Info["process"]>>

  export function create(input: {
    assistantMessage: MessageV2.Assistant
    sessionID: SessionID
    model: Provider.Model
    abort: AbortSignal
    goal?: SessionStatus.WorkerPhase
  }) {
    const toolcalls: Record<string, MessageV2.ToolPart> = {}
    let snapshot: string | undefined
    let blocked = false
    let attempt = 0
    let emptyResponseRetries = 0
    let needsCompaction = false
    const status = (status: SessionStatus.Info) => {
      if (!input.abort.aborted) SessionStatus.set(input.sessionID, status)
    }

    const result = {
      get message() {
        return input.assistantMessage
      },
      partFromToolCall(toolCallID: string) {
        return toolcalls[toolCallID]
      },
      async process(streamInput: LLM.StreamInput) {
        log.info("process")
        needsCompaction = false
        const shouldBreak = (await Config.get()).experimental?.continue_loop_on_deny !== true
        while (true) {
          const images: Record<string, ReturnType<typeof NativeImage.fields>> = {}
          const names: Record<string, Promise<string | undefined>> = {}
          const naming = new AbortController()
          let description = ""
          let currentText: MessageV2.TextPart | undefined
          let reasoningMap: Record<string, MessageV2.ReasoningPart> = {}
          const created = new Set<string>()
          const finish = async () => {
            if (currentText) {
              currentText.text = currentText.text.trimEnd()
              currentText.time = {
                start: currentText.time?.start ?? Date.now(),
                end: Date.now(),
              }
              await Session.updatePart(currentText)
              currentText = undefined
            }

            await Promise.all(
              Object.values(reasoningMap).map(async (part) => {
                part.text = part.text.trimEnd()
                part.time = {
                  ...part.time,
                  end: Date.now(),
                }
                await Session.updatePart(part)
              }),
            )
            reasoningMap = {}
          }

          const reset = async () => {
            const parts = await MessageV2.parts(input.assistantMessage.id)
            await Promise.all(
              parts
                .filter((part) => created.has(part.id))
                .map((part) =>
                  Session.removePart({
                    sessionID: part.sessionID,
                    messageID: part.messageID,
                    partID: part.id,
                  }),
                ),
            )
            currentText = undefined
            reasoningMap = {}
          }

          try {
            input.abort.throwIfAborted()
            status(input.goal ? { type: "busy", goal: input.goal } : { type: "busy" })
            let hasTextOutput = false
            let hasToolCall = false
            let native = false
            let compact = false
            const stream = await LLM.stream(streamInput)

            for await (const value of stream.fullStream) {
              input.abort.throwIfAborted()
              switch (value.type) {
                case "raw": {
                  const image = NativeImage.parse(value.rawValue)
                  if (!image) break
                  images[image.id] = { ...images[image.id], ...image.fields }
                  const part = toolcalls[image.id]
                  if (part?.tool !== "image_generation" || part.state.status !== "running") break
                  part.state.input = { ...part.state.input, ...images[image.id] }
                  await Session.updatePart(part)
                  break
                }
                case "start":
                  break

                case "reasoning-start":
                  if (value.id in reasoningMap) {
                    continue
                  }
                  const reasoningPart = {
                    id: PartID.ascending(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "reasoning" as const,
                    text: "",
                    time: {
                      start: Date.now(),
                    },
                    metadata: value.providerMetadata,
                  }
                  reasoningMap[value.id] = reasoningPart
                  created.add(reasoningPart.id)
                  await Session.updatePart(reasoningPart)
                  break

                case "reasoning-delta":
                  if (value.id in reasoningMap) {
                    const part = reasoningMap[value.id]
                    part.text += value.text
                    if (value.providerMetadata) part.metadata = value.providerMetadata
                    await Session.updatePartDelta({
                      sessionID: part.sessionID,
                      messageID: part.messageID,
                      partID: part.id,
                      field: "text",
                      delta: value.text,
                    })
                  }
                  break

                case "reasoning-end":
                  if (value.id in reasoningMap) {
                    const part = reasoningMap[value.id]
                    part.text = part.text.trimEnd()

                    part.time = {
                      ...part.time,
                      end: Date.now(),
                    }
                    if (value.providerMetadata) part.metadata = value.providerMetadata
                    await Session.updatePart(part)
                    delete reasoningMap[value.id]
                  }
                  break

                case "tool-input-start":
                  const part = await Session.updatePart({
                    id: toolcalls[value.id]?.id ?? PartID.ascending(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "tool",
                    tool: value.toolName,
                    callID: value.id,
                    metadata: {
                      ...value.providerMetadata,
                      ...(value.providerExecuted ? { providerExecuted: true } : {}),
                    },
                    state: {
                      status: "pending",
                      input: {},
                      raw: "",
                    },
                  })
                  toolcalls[value.id] = part as MessageV2.ToolPart
                  break

                case "tool-input-delta":
                  break

                case "tool-input-end":
                  break

                case "tool-call": {
                  const match = toolcalls[value.toolCallId]
                  const executed = value.providerExecuted || match?.metadata?.providerExecuted === true
                  if (!executed) hasToolCall = true
                  const part = await Session.updatePart({
                    ...match,
                    id: match?.id ?? PartID.ascending(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "tool",
                    tool: value.toolName,
                    callID: value.toolCallId,
                    state: {
                      status: "running",
                      input: {
                        ...value.input,
                        ...(value.toolName === "image_generation" ? images[value.toolCallId] : {}),
                      },
                      ...(executed && value.toolName === "image_generation"
                        ? { metadata: { request: NativeImage.request(streamInput.messages) } }
                        : {}),
                      time: {
                        start: Date.now(),
                      },
                    },
                    metadata: {
                      ...match?.metadata,
                      ...value.providerMetadata,
                      ...(executed ? { providerExecuted: true } : {}),
                    },
                  })
                  toolcalls[value.toolCallId] = part as MessageV2.ToolPart

                  if (executed && value.toolName === "image_generation" && !names[value.toolCallId]) {
                    names[value.toolCallId] = NativeImage.name(
                      streamInput,
                      description,
                      Object.keys(names).length + 1,
                      naming.signal,
                    ).then(async (title) => {
                      const part = toolcalls[value.toolCallId]
                      if (!title || naming.signal.aborted || input.abort.aborted || part?.state.status !== "running")
                        return title
                      part.state.title = title
                      part.state.metadata = { ...part.state.metadata, title }
                      await Session.updatePart(part).catch((error) => log.warn("image title update failed", { error }))
                      return title
                    })
                  }

                  if (executed) break
                  const parts = await MessageV2.parts(input.assistantMessage.id)
                  const lastThree = parts.slice(-DOOM_LOOP_THRESHOLD)

                  if (
                    lastThree.length === DOOM_LOOP_THRESHOLD &&
                    lastThree.every(
                      (p) =>
                        p.type === "tool" &&
                        p.metadata?.providerExecuted !== true &&
                        p.tool === value.toolName &&
                        p.state.status !== "pending" &&
                        JSON.stringify(p.state.input) === JSON.stringify(value.input),
                    )
                  ) {
                    const agent = await Agent.get(input.assistantMessage.agent)
                    await PermissionNext.ask({
                      permission: "doom_loop",
                      patterns: [value.toolName],
                      sessionID: input.assistantMessage.sessionID,
                      metadata: {
                        tool: value.toolName,
                        input: value.input,
                      },
                      always: [value.toolName],
                      ruleset: agent.permission,
                    })
                  }
                  break
                }
                case "tool-result": {
                  const match = toolcalls[value.toolCallId]
                  if (match && match.state.status === "running") {
                    const executed = value.providerExecuted || match.metadata?.providerExecuted === true
                    const result =
                      executed &&
                      match.tool === "image_generation" &&
                      typeof value.output === "object" &&
                      value.output !== null
                        ? { ...value.output, ...images[value.toolCallId] }
                        : value.output
                    const output = executed
                      ? await nativeResult(match, result, await names[value.toolCallId])
                      : value.output
                    if (executed) native = true
                    if (!executed && match.tool === "compact" && output.metadata?.compact === true) compact = true
                    await Session.updatePart({
                      ...match,
                      metadata: {
                        ...match.metadata,
                        ...value.providerMetadata,
                        ...(executed ? { providerExecuted: true } : {}),
                      },
                      state: {
                        status: "completed",
                        input: {
                          ...match.state.input,
                          ...value.input,
                          ...(executed && match.tool === "image_generation" ? NativeImage.fields(result) : {}),
                        },
                        output: output?.output ? stripAnsi(output.output) : "",
                        metadata: output.metadata,
                        title: output.title,
                        time: {
                          start: match.state.time.start,
                          end: Date.now(),
                        },
                        attachments: output.attachments,
                      },
                    })

                    delete toolcalls[value.toolCallId]
                    delete images[value.toolCallId]
                  }
                  break
                }

                case "tool-error": {
                  const match = toolcalls[value.toolCallId]
                  if (match && match.state.status === "running") {
                    const error = stripAnsi(value.error instanceof Error ? value.error.message : String(value.error))
                    await Session.updatePart({
                      ...match,
                      state: {
                        status: "error",
                        input: value.input ?? match.state.input,
                        error,
                        time: {
                          start: match.state.time.start,
                          end: Date.now(),
                        },
                      },
                    })

                    if (
                      value.error instanceof PermissionNext.RejectedError ||
                      value.error instanceof Question.RejectedError
                    ) {
                      blocked = shouldBreak
                    }
                    delete toolcalls[value.toolCallId]
                  }
                  break
                }
                case "error":
                  throw value.error

                case "start-step":
                  snapshot = await Snapshot.track()
                  await Session.updatePart({
                    id: PartID.ascending(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.sessionID,
                    snapshot,
                    type: "step-start",
                  })
                  break

                case "finish-step":
                  const usage = Session.getUsage({
                    model: input.model,
                    usage: value.usage,
                    metadata: value.providerMetadata,
                  })
                  const finishReason =
                    value.finishReason === "unknown" || (value.finishReason === "tool-calls" && native && !hasToolCall)
                      ? hasToolCall
                        ? "tool-calls"
                        : hasTextOutput || native
                          ? "stop"
                          : value.finishReason
                      : value.finishReason
                  input.assistantMessage.finish = finishReason
                  input.assistantMessage.cost += usage.cost
                  input.assistantMessage.tokens = usage.tokens
                  await Session.updatePart({
                    id: PartID.ascending(),
                    reason: finishReason,
                    snapshot: await Snapshot.track(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "step-finish",
                    tokens: usage.tokens,
                    cost: usage.cost,
                  })
                  await Session.updateMessage(input.assistantMessage)
                  if (snapshot) {
                    const patch = await Snapshot.patch(snapshot)
                    if (patch.files.length) {
                      await Session.updatePart({
                        id: PartID.ascending(),
                        messageID: input.assistantMessage.id,
                        sessionID: input.sessionID,
                        type: "patch",
                        hash: patch.hash,
                        files: patch.files,
                      })
                    }
                    snapshot = undefined
                  }
                  SessionSummary.summarize({
                    sessionID: input.sessionID,
                    messageID: input.assistantMessage.parentID,
                  })
                  if (
                    !input.assistantMessage.summary &&
                    (compact || (await SessionCompaction.isOverflow({ tokens: usage.tokens, model: input.model })))
                  ) {
                    needsCompaction = true
                  }
                  break

                case "text-start":
                  currentText = {
                    id: PartID.ascending(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "text",
                    text: "",
                    time: {
                      start: Date.now(),
                    },
                    metadata: value.providerMetadata,
                  }
                  created.add(currentText.id)
                  await Session.updatePart(currentText)
                  break

                case "text-delta":
                  description += value.text
                  if (currentText) {
                    currentText.text += value.text
                    if (value.text.trim().length > 0) hasTextOutput = true
                    if (value.providerMetadata) currentText.metadata = value.providerMetadata
                    await Session.updatePartDelta({
                      sessionID: currentText.sessionID,
                      messageID: currentText.messageID,
                      partID: currentText.id,
                      field: "text",
                      delta: value.text,
                    })
                  }
                  break

                case "text-end":
                  if (currentText) {
                    currentText.text = currentText.text.trimEnd()
                    const textOutput = await Plugin.trigger(
                      "experimental.text.complete",
                      {
                        sessionID: input.sessionID,
                        messageID: input.assistantMessage.id,
                        partID: currentText.id,
                      },
                      { text: currentText.text },
                    )
                    currentText.text = textOutput.text
                    currentText.time = {
                      start: Date.now(),
                      end: Date.now(),
                    }
                    if (value.providerMetadata) currentText.metadata = value.providerMetadata
                    await Session.updatePart(currentText)
                  }
                  currentText = undefined
                  break

                case "finish":
                  break

                default:
                  log.info("unhandled", {
                    ...value,
                  })
                  continue
              }
              if (needsCompaction) break
            }

            if (!input.assistantMessage.finish || input.assistantMessage.finish === "unknown") {
              if (hasToolCall) {
                input.assistantMessage.finish = "tool-calls"
                await Session.updateMessage(input.assistantMessage)
              } else if (hasTextOutput || native) {
                input.assistantMessage.finish = "stop"
                await Session.updateMessage(input.assistantMessage)
              } else if (emptyResponseRetries < EMPTY_RESPONSE_MAX_RETRIES) {
                emptyResponseRetries++
                const delay = SessionRetry.delay(emptyResponseRetries)
                log.warn("empty model response", {
                  sessionID: input.sessionID,
                  attempt: emptyResponseRetries,
                  next: Date.now() + delay,
                })
                input.assistantMessage.finish = undefined
                await Session.updateMessage(input.assistantMessage)
                status({
                  type: "retry",
                  ...(input.goal && { goal: input.goal }),
                  attempt: emptyResponseRetries,
                  message: "Provider returned an empty response",
                  next: Date.now() + delay,
                })
                await SessionRetry.sleep(delay, input.abort).catch(() => {})
                input.abort.throwIfAborted()
                continue
              } else {
                input.assistantMessage.error = new MessageV2.APIError({
                  message: `Provider returned no output after ${emptyResponseRetries + 1} attempts`,
                  isRetryable: false,
                  metadata: {
                    reason: "empty_model_response",
                    attempts: (emptyResponseRetries + 1).toString(),
                  },
                }).toObject()
                input.assistantMessage.finish = "error"
                Bus.publish(Session.Event.Error, {
                  sessionID: input.assistantMessage.sessionID,
                  error: input.assistantMessage.error,
                })
                status({ type: "idle" })
              }
            }
          } catch (e: any) {
            log.error("process", {
              error: e,
              stack: JSON.stringify(e.stack),
            })
            const error = MessageV2.fromError(e, { providerID: input.model.providerID })
            if (MessageV2.ContextOverflowError.isInstance(error)) {
              await finish()
              needsCompaction = true
              Bus.publish(Session.Event.Error, {
                sessionID: input.sessionID,
                error,
              })
            } else {
              const retry = SessionRetry.retryable(error)
              if (retry !== undefined) {
                await reset()
                attempt++
                const delay = SessionRetry.delay(attempt, error.name === "APIError" ? error : undefined)
                status({
                  type: "retry",
                  ...(input.goal && { goal: input.goal }),
                  attempt,
                  message: retry,
                  next: Date.now() + delay,
                })
                await SessionRetry.sleep(delay, input.abort).catch(() => {})
                input.abort.throwIfAborted()
                continue
              }
              await finish()
              input.assistantMessage.error = error
              Bus.publish(Session.Event.Error, {
                sessionID: input.assistantMessage.sessionID,
                error: input.assistantMessage.error,
              })
              status({ type: "idle" })
            }
          } finally {
            naming.abort()
          }
          if (snapshot) {
            const patch = await Snapshot.patch(snapshot)
            if (patch.files.length) {
              await Session.updatePart({
                id: PartID.ascending(),
                messageID: input.assistantMessage.id,
                sessionID: input.sessionID,
                type: "patch",
                hash: patch.hash,
                files: patch.files,
              })
            }
            snapshot = undefined
          }
          const p = await MessageV2.parts(input.assistantMessage.id)
          for (const part of p) {
            if (part.type === "tool" && part.state.status !== "completed" && part.state.status !== "error") {
              await Session.updatePart({
                ...part,
                state: {
                  ...part.state,
                  status: "error",
                  error: "Tool execution aborted",
                  time: {
                    start: Date.now(),
                    end: Date.now(),
                  },
                },
              })
            }
          }
          input.assistantMessage.time.completed = Date.now()
          await Session.updateMessage(input.assistantMessage)
          if (needsCompaction) return "compact"
          if (blocked) return "stop"
          if (input.assistantMessage.error) return "stop"
          return "continue"
        }
      },
    }
    return result
  }
}
