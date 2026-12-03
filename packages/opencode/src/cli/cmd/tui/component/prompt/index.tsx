import { BoxRenderable, TextareaRenderable, MouseEvent, PasteEvent, RGBA, t, dim, fg } from "@opentui/core"
import {
  createEffect,
  createMemo,
  type JSX,
  onMount,
  createSignal,
  onCleanup,
  on,
  Show,
  Switch,
  Match,
  For,
} from "solid-js"
import "opentui-spinner/solid"
import path from "path"
import { Filesystem } from "@/util/filesystem"
import { useLocal } from "@tui/context/local"
import { useTheme } from "@tui/context/theme"
import { EmptyBorder } from "@tui/component/border"
import { useSDK } from "@tui/context/sdk"
import { useRoute } from "@tui/context/route"
import { useSync } from "@tui/context/sync"
import { MessageID, PartID } from "@/session/schema"
import { createStore, produce, unwrap } from "solid-js/store"
import { useKeybind } from "@tui/context/keybind"
import { usePromptHistory, type PromptInfo } from "./history"
import { assign } from "./part"
import { usePromptStash } from "./stash"
import { DialogStash } from "../dialog-stash"
import { type AutocompleteRef, Autocomplete } from "./autocomplete"
import { useCommandDialog } from "../dialog-command"
import { useRenderer } from "@opentui/solid"
import { Editor } from "@tui/util/editor"
import { useExit } from "../../context/exit"
import { Clipboard } from "../../util/clipboard"
import type { FilePart } from "@opencode-ai/sdk/v2"
import { TuiEvent } from "../../event"
import { iife } from "@/util/iife"
import { Locale } from "@/util/locale"
import { formatDuration } from "@/util/format"
import { createColors, createFrames } from "../../ui/spinner.ts"
import { useDialog } from "@tui/ui/dialog"
import { DialogProvider as DialogProviderConnect } from "../dialog-provider"
import { DialogAlert } from "../../ui/dialog-alert"
import { DialogSelect } from "../../ui/dialog-select"
import { useToast } from "../../ui/toast"
import { useKV } from "../../context/kv"
import { useTextareaKeybindings } from "../textarea-keybindings"
import { DialogSkill } from "../dialog-skill"
import { hydrate } from "./session"
import { Variant } from "@tui/util/variant"
import { DialogBtw } from "../dialog-btw"
import { DialogPrompt } from "../../ui/dialog-prompt"
import { useVoice } from "../../context/voice"
import { voice } from "./voice"
import * as Goal from "./goal"

export type PromptProps = {
  sessionID?: string
  workspaceID?: string
  agent?: string
  model?: {
    providerID: string
    modelID: string
  }
  variant?: string
  visible?: boolean
  disabled?: boolean
  onSubmit?: () => void
  ref?: (ref: PromptRef) => void
  hint?: JSX.Element
  showPlaceholder?: boolean
}

export type PromptRef = {
  focused: boolean
  current: PromptInfo
  set(prompt: PromptInfo): void
  reset(): void
  blur(): void
  focus(): void
  submit(): void
  voice(text: string): Promise<{ sessionID: string; messageID: string }>
  defer(): void
}

const PLACEHOLDERS = ["Fix a TODO in the codebase", "What is the tech stack of this project?", "Fix broken tests"]
const SHELL_PLACEHOLDERS = ["ls -la", "git status", "pwd"]

export function Prompt(props: PromptProps) {
  let input: TextareaRenderable
  let anchor: BoxRenderable
  let autocomplete: AutocompleteRef

  const keybind = useKeybind()
  const local = useLocal()
  const speech = useVoice()
  const sdk = useSDK()
  const route = useRoute()
  const sync = useSync()
  const dialog = useDialog()
  const toast = useToast()
  const status = createMemo(() => sync.data.session_status?.[props.sessionID ?? ""] ?? { type: "idle" })
  const selectedAgent = createMemo(() => props.agent ?? local.agent.current().name)
  const ultraAllowed = createMemo(() =>
    Variant.available(sync.data.agent.find((item) => item.name === selectedAgent())),
  )
  const selectedModel = createMemo(() => props.model ?? local.model.current())
  const selectedVariant = createMemo(() =>
    props.agent ? props.variant : local.model.ultra.active() ? Variant.ULTRA : local.model.variant.current(),
  )
  const selectedModelInfo = createMemo(() => {
    const model = selectedModel()
    if (!model) return local.model.parsed()
    const provider = sync.data.provider.find((item) => item.id === model.providerID)
    return {
      provider: provider?.name ?? model.providerID,
      model: provider?.models[model.modelID]?.name ?? model.modelID,
    }
  })
  const history = usePromptHistory()
  const stash = usePromptStash()
  const command = useCommandDialog()
  const renderer = useRenderer()
  const { theme, syntax } = useTheme()
  const kv = useKV()
  const [autoaccept, setAutoaccept] = kv.signal<"none" | "edit" | "yolo" | "autoreject">(
    "permission_auto_accept",
    "edit",
  )
  const perms = ["none", "edit", "yolo", "autoreject"] as const
  const perm = (mode: (typeof perms)[number]) => (mode === "none" ? "prompt" : mode === "edit" ? "autoedit" : mode)
  const [memory, setMemory] = kv.signal<"none" | "remember" | "readonly" | "full">("memory_mode", "none")
  const modes = ["none", "remember", "readonly", "full"] as const
  const label = (mode: (typeof modes)[number]) => (mode === "full" ? "remember+read" : mode)
  const [ultra, setUltra] = createSignal<number>()
  let timer: ReturnType<typeof setInterval> | undefined

  function stopUltra() {
    if (timer) clearInterval(timer)
    timer = undefined
    setUltra(undefined)
  }

  function animateUltra() {
    stopUltra()
    if (!kv.get("animations_enabled", true)) return
    let frame = 0
    setUltra(frame)
    timer = setInterval(() => {
      frame++
      if (frame < Variant.FRAMES) {
        setUltra(frame)
        return
      }
      stopUltra()
    }, 20)
  }

  onCleanup(stopUltra)

  function promptModelWarning() {
    toast.show({
      variant: "warning",
      message: "Connect a provider to send prompts",
      duration: 3000,
    })
    if (sync.data.provider.length === 0) {
      dialog.replace(() => <DialogProviderConnect />)
    }
  }

  const textareaKeybindings = useTextareaKeybindings()

  const fileStyleId = syntax().getStyleId("extmark.file")!
  const agentStyleId = syntax().getStyleId("extmark.agent")!
  const skillStyleId = syntax().getStyleId("extmark.skill")!
  const pasteStyleId = syntax().getStyleId("extmark.paste")!
  let promptPartTypeId = 0

  sdk.event.on(TuiEvent.PromptAppend.type, (evt) => {
    if (!input || input.isDestroyed) return
    input.insertText(evt.properties.text)
    setTimeout(() => {
      // setTimeout is a workaround and needs to be addressed properly
      if (!input || input.isDestroyed) return
      input.getLayoutNode().markDirty()
      input.gotoBufferEnd()
      renderer.requestRender()
    }, 0)
  })

  createEffect(() => {
    if (props.disabled) input.cursorColor = theme.backgroundElement
    if (!props.disabled) input.cursorColor = theme.text
  })

  const lastUserMessage = createMemo(() => {
    if (!props.sessionID) return undefined
    const messages = sync.data.message[props.sessionID]
    if (!messages) return undefined
    return messages.findLast((m) => m.role === "user")
  })

  const [store, setStore] = createStore<{
    prompt: PromptInfo
    mode: "normal" | "shell"
    extmarkToPartIndex: Map<number, number>
    interrupt: number
    placeholder: number
  }>({
    placeholder: Math.floor(Math.random() * PLACEHOLDERS.length),
    prompt: {
      input: "",
      parts: [],
    },
    mode: "normal",
    extmarkToPartIndex: new Map(),
    interrupt: 0,
  })

  createEffect(
    on(
      () => props.sessionID,
      () => {
        setStore("placeholder", Math.floor(Math.random() * PLACEHOLDERS.length))
      },
      { defer: true },
    ),
  )

  // Initialize agent/model/variant from last user message when the root session changes
  let syncedSessionID: string | undefined
  createEffect(() => {
    const sessionID = props.sessionID
    const value = hydrate({
      session: sessionID ? sync.session.get(sessionID) : undefined,
      id: syncedSessionID,
      msg: lastUserMessage(),
      agents: local.agent.list().map((x) => x.name),
    })
    if (!value) return

    syncedSessionID = value.id
    local.agent.set(value.msg.agent)
    if (value.msg.model) local.model.set(value.msg.model)
    local.model.variant.set(value.msg.variant)
  })

  command.register(() => {
    return [
      {
        title: !ultraAllowed()
          ? `Ultra mode unavailable for ${Locale.titlecase(selectedAgent())}`
          : selectedVariant() === Variant.ULTRA
            ? "Disable Ultra mode"
            : "Enable Ultra mode",
        description: ultraAllowed()
          ? "Toggle proactive Teammate collaboration"
          : "Set ultra_mode_allowed to true for this agent",
        value: "mode.ultra",
        category: "Mode",
        enabled: !props.agent && ultraAllowed() && local.model.ultra.supported(),
        slash: {
          name: "ultra",
        },
        onSelect: (dialog) => {
          if (!ultraAllowed()) {
            dialog.clear()
            toast.show({ variant: "warning", message: `Ultra mode is not allowed for ${selectedAgent()}` })
            return
          }
          const enabled = selectedVariant() !== Variant.ULTRA
          local.model.ultra.set(enabled)
          if (enabled) animateUltra()
          if (!enabled) stopUltra()
          dialog.clear()
        },
      },
      {
        title: "Permission mode",
        value: "permission.auto_accept.list",
        search: "permission mode auto-accept prompt autoedit yolo autoreject",
        category: "Agent",
        onSelect: (dialog) => {
          dialog.replace(() => (
            <DialogSelect
              title="Permission mode"
              current={autoaccept()}
              options={[
                { title: "Prompt", value: "none", description: "Prompt for all permissions" },
                { title: "Autoedit", value: "edit", description: "Auto-accept all permissions in current directory" },
                {
                  title: "Yolo",
                  value: "yolo",
                  description: "Auto-accept all permissions in any directory",
                },
                { title: "Autoreject", value: "autoreject", description: "Auto-reject all permissions" },
              ]}
              onSelect={(option) => {
                setAutoaccept(option.value)
                dialog.clear()
              }}
            />
          ))
        },
      },
      {
        title: "Permission mode cycle",
        value: "permission.auto_accept.cycle",
        keybind: "permission_auto_accept_toggle",
        category: "Agent",
        hidden: true,
        onSelect: () => {
          setAutoaccept(() => perms[(perms.indexOf(autoaccept()) + 1) % perms.length])
        },
      },
      {
        title: "Memory",
        value: "memory.list",
        search: "memory remember readonly full remember+read agentgraph",
        category: "Agent",
        onSelect: (dialog) => {
          dialog.replace(() => (
            <DialogSelect
              title="Memory"
              current={memory()}
              options={[
                { title: "None", value: "none", description: "Do not use agentgraph memory" },
                { title: "Remember", value: "remember", description: "Add useful memory nodes after turns" },
                { title: "Readonly", value: "readonly", description: "Read existing memory with memory_fetch" },
                {
                  title: "Remember+read",
                  value: "full",
                  description: "Read existing memory and add useful nodes after turns",
                },
              ]}
              onSelect={(option) => {
                setMemory(option.value)
                dialog.clear()
              }}
            />
          ))
        },
      },
      {
        title: "Memory cycle",
        value: "memory.cycle",
        keybind: "memory_cycle",
        category: "Agent",
        hidden: true,
        onSelect: () => {
          setMemory(() => modes[(modes.indexOf(memory()) + 1) % modes.length])
        },
      },
      {
        title: "Memory info",
        value: "memory.info",
        category: "Session",
        slash: {
          name: "memory-info",
        },
        onSelect: (dialog) => {
          const sessionID = props.sessionID
          if (!sessionID) return
          const entries = (sync.data.message[sessionID] ?? []).flatMap((msg) =>
            (sync.data.part[msg.id] ?? []).flatMap((part) => {
              if (part.type !== "text" || !part.text || !part.synthetic || part.metadata?.memory !== "agentgraph")
                return []
              const match = part.text.match(/^<agentgraph-memory(?: date="([^"]+)")?>\n?/)
              const time = part.metadata.memoryTime
              const stamp = typeof time === "number" ? time : typeof time === "string" ? Number(time) : NaN
              const date = match?.[1] ?? (Number.isFinite(stamp) ? new Date(stamp).toLocaleString() : "Unknown date")
              return [
                `${date}\n${part.text.replace(/^<agentgraph-memory(?: date="[^"]+")?>\n?/, "").replace(/\n?<\/agentgraph-memory>$/, "")}`,
              ]
            }),
          )
          DialogAlert.show(
            dialog,
            "Memory Info",
            entries.length ? entries.join("\n\n---\n\n") : "No memory nodes recorded.",
          )
        },
      },
      {
        title: "Clear prompt",
        value: "prompt.clear",
        category: "Prompt",
        hidden: true,
        onSelect: (dialog) => {
          input.extmarks.clear()
          input.clear()
          dialog.clear()
        },
      },
      {
        title: "Submit prompt",
        value: "prompt.submit",
        keybind: "input_submit",
        category: "Prompt",
        hidden: true,
        onSelect: (dialog) => {
          if (!input.focused) return
          dialog.clear()
          submit()
        },
      },
      {
        title: "Paste",
        value: "prompt.paste",
        keybind: "input_paste",
        category: "Prompt",
        hidden: true,
        onSelect: async () => {
          const content = await Clipboard.read()
          if (content?.mime.startsWith("image/")) {
            await pasteImage({
              filename: "clipboard",
              mime: content.mime,
              content: content.data,
            })
          }
        },
      },
      {
        title: "Interrupt session",
        value: "session.interrupt",
        keybind: "session_interrupt",
        category: "Session",
        hidden: true,
        enabled: status().type !== "idle",
        onSelect: (dialog) => {
          if (autocomplete.visible) return
          if (!input.focused) return
          // TODO: this should be its own command
          if (store.mode === "shell") {
            setStore("mode", "normal")
            return
          }
          if (!props.sessionID) return

          setStore("interrupt", store.interrupt + 1)

          setTimeout(() => {
            setStore("interrupt", 0)
          }, 5000)

          if (store.interrupt >= 2) {
            sdk.client.session.abort({
              sessionID: props.sessionID,
            })
            setStore("interrupt", 0)
          }
          dialog.clear()
        },
      },
      {
        title: "Open editor",
        category: "Session",
        keybind: "editor_open",
        value: "prompt.editor",
        slash: {
          name: "editor",
        },
        onSelect: async (dialog) => {
          dialog.clear()

          // replace summarized text parts with the actual text
          const text = store.prompt.parts
            .filter((p) => p.type === "text")
            .reduce((acc, p) => {
              if (!p.source) return acc
              return acc.replace(p.source.text.value, p.text)
            }, store.prompt.input)

          const nonTextParts = store.prompt.parts.filter((p) => p.type !== "text")

          const value = text
          const content = await Editor.open({ value, renderer })
          if (!content) return

          input.setText(content)

          // Update positions for nonTextParts based on their location in new content
          // Filter out parts whose virtual text was deleted
          // this handles a case where the user edits the text in the editor
          // such that the virtual text moves around or is deleted
          const updatedNonTextParts = nonTextParts
            .map((part) => {
              let virtualText = ""
              if (part.type === "file" && part.source?.text) {
                virtualText = part.source.text.value
              } else if (part.type === "agent" && part.source) {
                virtualText = part.source.value
              }

              if (!virtualText) return part

              const newStart = content.indexOf(virtualText)
              // if the virtual text is deleted, remove the part
              if (newStart === -1) return null

              const newEnd = newStart + virtualText.length

              if (part.type === "file" && part.source?.text) {
                return {
                  ...part,
                  source: {
                    ...part.source,
                    text: {
                      ...part.source.text,
                      start: newStart,
                      end: newEnd,
                    },
                  },
                }
              }

              if (part.type === "agent" && part.source) {
                return {
                  ...part,
                  source: {
                    ...part.source,
                    start: newStart,
                    end: newEnd,
                  },
                }
              }

              return part
            })
            .filter((part) => part !== null)

          setStore("prompt", {
            input: content,
            // keep only the non-text parts because the text parts were
            // already expanded inline
            parts: updatedNonTextParts,
          })
          restoreExtmarksFromParts(updatedNonTextParts)
          input.cursorOffset = Bun.stringWidth(content)
        },
      },
      {
        title: "Skills",
        value: "prompt.skills",
        category: "Prompt",
        slash: {
          name: "skills",
        },
        onSelect: () => {
          dialog.replace(() => (
            <DialogSkill
              onSelect={(skill) => {
                input.setText(`/${skill} `)
                setStore("prompt", {
                  input: `/${skill} `,
                  parts: [],
                })
                input.gotoBufferEnd()
              }}
            />
          ))
        },
      },
    ]
  })

  const ref: PromptRef = {
    get focused() {
      return input.focused
    },
    get current() {
      return store.prompt
    },
    focus() {
      input.focus()
    },
    blur() {
      input.blur()
    },
    set(prompt) {
      input.setText(prompt.input)
      setStore("prompt", prompt)
      if (prompt.mode) setStore("mode", prompt.mode)
      restoreExtmarksFromParts(prompt.parts)
      input.gotoBufferEnd()
    },
    reset() {
      input.clear()
      input.extmarks.clear()
      setStore("prompt", {
        input: "",
        parts: [],
      })
      setStore("extmarkToPartIndex", new Map())
    },
    submit() {
      submit()
    },
    async voice(text) {
      if (!input || input.isDestroyed)
        throw new Error("No active prompt is available. Open a session or the home screen and retry voice delegation.")
      const session = props.sessionID
      const result = await voice(sdk.client, {
        text,
        disabled: props.disabled,
        sessionID: session,
        workspaceID: props.workspaceID,
        agent: selectedAgent(),
        model: selectedModel(),
        variant: selectedVariant(),
        memory: memory(),
      })
      history.append({ input: text, parts: [], mode: "normal" })
      // Navigation remounts the home prompt; carry the latest draft, not the voice text.
      if (!session && !input.isDestroyed)
        route.navigate({
          type: "session",
          sessionID: result.sessionID,
          initialPrompt: structuredClone(unwrap({ ...store.prompt, mode: store.mode })),
        })
      return result
    },
    defer() {
      submit({ deferred: true })
    },
  }

  createEffect(() => {
    if (props.visible !== false) input?.focus()
    if (props.visible === false) input?.blur()
  })

  function restoreExtmarksFromParts(parts: PromptInfo["parts"]) {
    input.extmarks.clear()
    setStore("extmarkToPartIndex", new Map())

    parts.forEach((part, partIndex) => {
      let start = 0
      let end = 0
      let virtualText = ""
      let styleId: number | undefined

      if (part.type === "file" && part.source?.text) {
        start = part.source.text.start
        end = part.source.text.end
        virtualText = part.source.text.value
        styleId = fileStyleId
      } else if (part.type === "agent" && part.source) {
        start = part.source.start
        end = part.source.end
        virtualText = part.source.value
        styleId = agentStyleId
      } else if (part.type === "text" && part.source?.text) {
        start = part.source.text.start
        end = part.source.text.end
        virtualText = part.source.text.value
        styleId = pasteStyleId
      }

      if (virtualText) {
        const extmarkId = input.extmarks.create({
          start,
          end,
          virtual: true,
          styleId,
          typeId: promptPartTypeId,
        })
        setStore("extmarkToPartIndex", (map: Map<number, number>) => {
          const newMap = new Map(map)
          newMap.set(extmarkId, partIndex)
          return newMap
        })
      }
    })
  }

  function syncExtmarksWithPromptParts() {
    const allExtmarks = input.extmarks.getAllForTypeId(promptPartTypeId)
    setStore(
      produce((draft) => {
        const newMap = new Map<number, number>()
        const newParts: typeof draft.prompt.parts = []

        for (const extmark of allExtmarks) {
          const partIndex = draft.extmarkToPartIndex.get(extmark.id)
          if (partIndex !== undefined) {
            const part = draft.prompt.parts[partIndex]
            if (part) {
              if (part.type === "agent" && part.source) {
                part.source.start = extmark.start
                part.source.end = extmark.end
              } else if (part.type === "file" && part.source?.text) {
                part.source.text.start = extmark.start
                part.source.text.end = extmark.end
              } else if (part.type === "text" && part.source?.text) {
                part.source.text.start = extmark.start
                part.source.text.end = extmark.end
              }
              newMap.set(extmark.id, newParts.length)
              newParts.push(part)
            }
          }
        }

        draft.extmarkToPartIndex = newMap
        draft.prompt.parts = newParts
      }),
    )
  }

  command.register(() => [
    {
      title: "Session goal",
      description: "Set an objective, show status, or pause, resume, or clear the goal",
      value: "prompt.goal",
      category: "Prompt",
      enabled: !props.disabled,
      slash: {
        name: Goal.name,
        complete: () => {
          input.setText("/goal ")
          input.gotoBufferEnd()
        },
      },
      onSelect: () => {
        dialog.clear()
        void goalControl("status")
      },
    },
    {
      title: "Ask a side question",
      description: "Ask about this conversation without interrupting or saving to history",
      value: "prompt.btw",
      category: "Prompt",
      slash: { name: "btw" },
      enabled: !!props.sessionID,
      onSelect: () => btw(),
    },
    {
      title: "Stash prompt",
      value: "prompt.stash",
      category: "Prompt",
      enabled: !!store.prompt.input,
      onSelect: (dialog) => {
        if (!store.prompt.input) return
        stash.push({
          input: store.prompt.input,
          parts: store.prompt.parts,
        })
        input.extmarks.clear()
        input.clear()
        setStore("prompt", { input: "", parts: [] })
        setStore("extmarkToPartIndex", new Map())
        dialog.clear()
      },
    },
    {
      title: "Stash pop",
      value: "prompt.stash.pop",
      category: "Prompt",
      enabled: stash.list().length > 0,
      onSelect: (dialog) => {
        const entry = stash.pop()
        if (entry) {
          input.setText(entry.input)
          setStore("prompt", { input: entry.input, parts: entry.parts })
          restoreExtmarksFromParts(entry.parts)
          input.gotoBufferEnd()
        }
        dialog.clear()
      },
    },
    {
      title: "Stash list",
      value: "prompt.stash.list",
      category: "Prompt",
      enabled: stash.list().length > 0,
      onSelect: (dialog) => {
        dialog.replace(() => (
          <DialogStash
            onSelect={(entry) => {
              input.setText(entry.input)
              setStore("prompt", { input: entry.input, parts: entry.parts })
              restoreExtmarksFromParts(entry.parts)
              input.gotoBufferEnd()
            }}
          />
        ))
      },
    },
  ])

  function btw(question = "") {
    const sessionID = props.sessionID
    const model = selectedModel()
    if (!sessionID) {
      toast.show({ variant: "warning", message: "Start a conversation before asking a side question." })
      return
    }
    if (!model) {
      promptModelWarning()
      return
    }
    if (!question.trim()) {
      dialog.replace(() => (
        <DialogPrompt
          title="Ask a side question"
          placeholder="What would you like to know about this conversation?"
          onConfirm={(text) => {
            if (text.trim()) btw(text.trim())
          }}
        />
      ))
      return
    }
    dialog.replace(() => <DialogBtw sessionID={sessionID} model={model} question={question} />)
  }

  function expanded() {
    let text = store.prompt.input
    const marks = input.extmarks.getAllForTypeId(promptPartTypeId).sort((a, b) => b.start - a.start)
    for (const mark of marks) {
      const index = store.extmarkToPartIndex.get(mark.id)
      const part = index === undefined ? undefined : store.prompt.parts[index]
      if (part?.type !== "text" || !part.text) continue
      text = text.slice(0, mark.start) + part.text + text.slice(mark.end)
    }
    return text
  }

  function goalError(action: string, err: unknown) {
    const detail = Goal.error(err)
    toast.show({
      variant: "error",
      message: `Could not ${action}${detail ? `: ${detail}` : ". No error details were returned."}`,
    })
  }

  async function goalControl(action: "status" | "pause" | "clear") {
    const sessionID = props.sessionID
    if (!sessionID) {
      toast.show({ variant: "info", message: "No session goal. Use /goal <objective> to start one." })
      return
    }
    const session = sdk.client.session
    const opts = { throwOnError: true } as const
    if (action === "status") {
      await session.goal({ sessionID }, opts).then(
        ({ data }) => void DialogAlert.show(dialog, "Session goal", Goal.status(data)),
        (err: unknown) => goalError("read goal status", err),
      )
      return
    }
    await (action === "pause" ? session.pauseGoal({ sessionID }, opts) : session.clearGoal({ sessionID }, opts)).then(
      ({ data }) => toast.show(Goal.feedback(action, data)),
      (err: unknown) => goalError(`${action} goal`, err),
    )
  }

  async function submit(opts?: { deferred?: boolean }) {
    if (props.disabled) return
    if (!store.prompt.input) return
    const trimmed = store.prompt.input.trim()
    const goal = store.mode === "normal" && Goal.parse(trimmed) ? Goal.parse(expanded()) : undefined
    if (autocomplete?.visible && !(goal && autocomplete.visible === "/")) return
    if (goal) {
      if (store.prompt.parts.some((part) => part.type !== "text")) {
        toast.show({ variant: "warning", message: "Goals support text only. Remove attachments first." })
        return
      }
      if (goal.action === "status" || goal.action === "pause" || goal.action === "clear") {
        clear(true)
        await goalControl(goal.action)
        return
      }
      if (goal.action === "resume" && !props.sessionID) {
        clear(true)
        toast.show({ variant: "info", message: "No session goal to resume. Use /goal <objective> to start one." })
        return
      }
      if (status().type !== "idle") {
        toast.show({ variant: "warning", message: `Wait for the session to finish before you ${goal.action} a goal.` })
        return
      }
    }
    if (store.mode === "normal" && /^\/btw(?:\s|$)/.test(trimmed)) {
      if (store.prompt.parts.some((part) => part.type !== "text")) {
        toast.show({ variant: "warning", message: "Side questions support text only. Remove attachments first." })
        return
      }
      const question = expanded().trim().slice(4).trim()
      if (props.sessionID && selectedModel()) clear(false)
      btw(question)
      return
    }
    if (trimmed === "exit" || trimmed === "quit" || trimmed === ":q") {
      exit()
      return
    }
    if (store.mode === "normal" && /^\/[^\s]+$/.test(trimmed) && command.triggerSlash(trimmed.slice(1))) {
      clear(false)
      props.onSubmit?.()
      return
    }
    const model = selectedModel()
    const agent = selectedAgent()
    if (!model) {
      promptModelWarning()
      return
    }

    let sessionID = props.sessionID
    if (sessionID == null) {
      const res = await sdk.client.session.create({
        workspaceID: props.workspaceID,
      })

      if (res.error) {
        console.log("Creating a session failed:", res.error)

        toast.show({
          message: "Creating a session failed. Open console for more details.",
          variant: "error",
        })

        return
      }

      sessionID = res.data.id
    }

    const messageID = MessageID.ascending()
    const inputText = expanded()
    const defer = opts?.deferred && status().type !== "idle"

    // Filter out text parts (pasted content) since they're now expanded inline
    const nonTextParts = store.prompt.parts.filter((part) => part.type !== "text")

    // Capture mode before it gets reset
    const currentMode = store.mode
    const variant = selectedVariant()

    if (goal) {
      void sdk.client.session
        .command(
          {
            sessionID,
            command: Goal.name,
            arguments: goal.args,
            agent,
            model: `${model.providerID}/${model.modelID}`,
            messageID,
            variant,
          },
          { throwOnError: true },
        )
        .catch((err: unknown) => goalError(`${goal.action} goal`, err))
    } else if (store.mode === "shell") {
      sdk.client.session.shell({
        sessionID,
        agent,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
        },
        command: inputText,
      })
      setStore("mode", "normal")
    } else if (
      inputText.startsWith("/") &&
      iife(() => {
        const firstLine = inputText.split("\n")[0]
        const command = firstLine.split(" ")[0].slice(1)
        return sync.data.command.some((x) => x.name === command)
      })
    ) {
      // Parse command from first line, preserve multi-line content in arguments
      const firstLineEnd = inputText.indexOf("\n")
      const firstLine = firstLineEnd === -1 ? inputText : inputText.slice(0, firstLineEnd)
      const [command, ...firstLineArgs] = firstLine.split(" ")
      const restOfInput = firstLineEnd === -1 ? "" : inputText.slice(firstLineEnd + 1)
      const args = firstLineArgs.join(" ") + (restOfInput ? "\n" + restOfInput : "")

      sdk.client.session.command({
        sessionID,
        command: command.slice(1),
        arguments: args,
        agent,
        model: `${model.providerID}/${model.modelID}`,
        messageID,
        variant,
        parts: nonTextParts
          .filter((x) => x.type === "file")
          .map((x) => ({
            id: PartID.ascending(),
            ...x,
          })),
      })
    } else {
      sdk.client.session
        .promptAsync({
          sessionID,
          ...model,
          messageID,
          agent,
          model,
          variant,
          memory: memory() === "none" ? undefined : memory(),
          parts: [
            {
              id: PartID.ascending(),
              type: "text",
              text: inputText,
            },
            ...nonTextParts.map(assign),
          ],
          deferred: defer || undefined,
          noReply: defer || undefined,
        })
        .catch((error) => {
          if (!props.agent) return
          const message = (error as any)?.data?.message ?? (error as Error)?.message ?? "Unable to continue subagent"
          toast.show({ variant: "error", message })
        })
    }
    history.append({
      ...store.prompt,
      mode: currentMode,
    })
    clear(false)
    props.onSubmit?.()

    // temporary hack to make sure the message is sent
    if (!props.sessionID)
      setTimeout(() => {
        route.navigate({
          type: "session",
          sessionID,
        })
      }, 50)
  }

  function clear(save: boolean) {
    if (save && store.prompt.input) {
      history.append({
        ...store.prompt,
        mode: store.mode,
      })
    }
    input.extmarks.clear()
    input.clear()
    setStore("prompt", {
      input: "",
      parts: [],
    })
    setStore("extmarkToPartIndex", new Map())
  }
  const exit = useExit()

  function pasteText(text: string, virtualText: string) {
    const currentOffset = input.visualCursor.offset
    const extmarkStart = currentOffset
    const extmarkEnd = extmarkStart + virtualText.length

    input.insertText(virtualText + " ")

    const extmarkId = input.extmarks.create({
      start: extmarkStart,
      end: extmarkEnd,
      virtual: true,
      styleId: pasteStyleId,
      typeId: promptPartTypeId,
    })

    setStore(
      produce((draft) => {
        const partIndex = draft.prompt.parts.length
        draft.prompt.parts.push({
          type: "text" as const,
          text,
          source: {
            text: {
              start: extmarkStart,
              end: extmarkEnd,
              value: virtualText,
            },
          },
        })
        draft.extmarkToPartIndex.set(extmarkId, partIndex)
      }),
    )
  }

  async function pasteImage(file: { filename?: string; content: string; mime: string }) {
    const currentOffset = input.visualCursor.offset
    const extmarkStart = currentOffset
    const count = store.prompt.parts.filter((x) => x.type === "file" && x.mime.startsWith("image/")).length
    const virtualText = `[Image ${count + 1}]`
    const extmarkEnd = extmarkStart + virtualText.length
    const textToInsert = virtualText + " "

    input.insertText(textToInsert)

    const extmarkId = input.extmarks.create({
      start: extmarkStart,
      end: extmarkEnd,
      virtual: true,
      styleId: pasteStyleId,
      typeId: promptPartTypeId,
    })

    const part: Omit<FilePart, "id" | "messageID" | "sessionID"> = {
      type: "file" as const,
      mime: file.mime,
      filename: file.filename,
      url: `data:${file.mime};base64,${file.content}`,
      source: {
        type: "file",
        path: file.filename ?? "",
        text: {
          start: extmarkStart,
          end: extmarkEnd,
          value: virtualText,
        },
      },
    }
    setStore(
      produce((draft) => {
        const partIndex = draft.prompt.parts.length
        draft.prompt.parts.push(part)
        draft.extmarkToPartIndex.set(extmarkId, partIndex)
      }),
    )
    return
  }

  const highlight = createMemo(() => {
    if (keybind.leader) return theme.border
    if (store.mode === "shell") return theme.primary
    return local.agent.color(selectedAgent())
  })

  const showVariant = createMemo(() => {
    if (props.agent) return props.variant !== undefined
    if (selectedVariant() === Variant.ULTRA) return true
    const variants = local.model.variant.list()
    if (variants.length === 0) return false
    const current = local.model.variant.current()
    return !!current
  })

  const badges = createMemo(() => {
    return [
      showVariant()
        ? {
            text: Variant.label(selectedVariant()),
            fg: selectedVariant() === Variant.ULTRA ? theme.success : theme.warning,
            bold: true,
            ultra: selectedVariant() === Variant.ULTRA,
          }
        : undefined,
      memory() !== "none"
        ? {
            text: label(memory()),
            fg: theme.info,
            bold: true,
            ultra: false,
          }
        : undefined,
    ].filter((item) => item !== undefined)
  })

  function ultraColor(index: number) {
    const frame = ultra()
    if (frame === undefined) return theme.success
    const mix = (to: RGBA, ratio: number) =>
      RGBA.fromInts(
        Math.round((theme.success.r + (to.r - theme.success.r) * ratio) * 255),
        Math.round((theme.success.g + (to.g - theme.success.g) * ratio) * 255),
        Math.round((theme.success.b + (to.b - theme.success.b) * ratio) * 255),
      )
    const from = theme.success
    const to = mix(theme.text, 0.82)
    const ratio = Variant.gradient(frame, index)
    return RGBA.fromInts(
      Math.round((from.r + (to.r - from.r) * ratio) * 255),
      Math.round((from.g + (to.g - from.g) * ratio) * 255),
      Math.round((from.b + (to.b - from.b) * ratio) * 255),
    )
  }

  const placeholderText = createMemo(() => {
    if (props.sessionID) return undefined
    if (store.mode === "shell") {
      const example = SHELL_PLACEHOLDERS[store.placeholder % SHELL_PLACEHOLDERS.length]
      return `Run a command... "${example}"`
    }
    return `Ask anything... "${PLACEHOLDERS[store.placeholder % PLACEHOLDERS.length]}"`
  })

  const spinnerDef = createMemo(() => {
    const color = speech.active() ? theme.success : local.agent.color(selectedAgent())
    return {
      frames: createFrames({
        color,
        style: "blocks",
        inactiveFactor: 0.6,
        // enableFading: false,
        minAlpha: 0.3,
      }),
      color: createColors({
        color,
        style: "blocks",
        inactiveFactor: 0.6,
        // enableFading: false,
        minAlpha: 0.3,
      }),
    }
  })

  return (
    <>
      <Autocomplete
        sessionID={props.sessionID}
        ref={(r) => (autocomplete = r)}
        anchor={() => anchor}
        input={() => input}
        setPrompt={(cb) => {
          setStore("prompt", produce(cb))
        }}
        setExtmark={(partIndex, extmarkId) => {
          setStore("extmarkToPartIndex", (map: Map<number, number>) => {
            const newMap = new Map(map)
            newMap.set(extmarkId, partIndex)
            return newMap
          })
        }}
        value={store.prompt.input}
        fileStyleId={fileStyleId}
        agentStyleId={agentStyleId}
        skillStyleId={skillStyleId}
        promptPartTypeId={() => promptPartTypeId}
      />
      <box ref={(r) => (anchor = r)} visible={props.visible !== false}>
        <box
          border={["left"]}
          borderColor={highlight()}
          customBorderChars={{
            ...EmptyBorder,
            vertical: "┃",
            bottomLeft: "╹",
          }}
        >
          <box
            paddingLeft={2}
            paddingRight={2}
            paddingTop={1}
            flexShrink={0}
            backgroundColor={theme.backgroundElement}
            flexGrow={1}
          >
            <textarea
              placeholder={placeholderText()}
              textColor={keybind.leader ? theme.textMuted : theme.text}
              focusedTextColor={keybind.leader ? theme.textMuted : theme.text}
              minHeight={1}
              maxHeight={6}
              onContentChange={() => {
                const value = input.plainText
                setStore("prompt", "input", value)
                autocomplete.onInput(value)
                syncExtmarksWithPromptParts()
              }}
              keyBindings={textareaKeybindings()}
              onKeyDown={async (e) => {
                if (props.disabled) {
                  e.preventDefault()
                  return
                }
                // Handle clipboard paste (Ctrl+V) - check for images first on Windows
                // This is needed because Windows terminal doesn't properly send image data
                // through bracketed paste, so we need to intercept the keypress and
                // directly read from clipboard before the terminal handles it
                if (keybind.match("input_paste", e)) {
                  const content = await Clipboard.read()
                  if (content?.mime.startsWith("image/")) {
                    e.preventDefault()
                    await pasteImage({
                      filename: "clipboard",
                      mime: content.mime,
                      content: content.data,
                    })
                    return
                  }
                  // If no image, let the default paste behavior continue
                }
                if (keybind.match("input_clear", e) && store.prompt.input !== "") {
                  clear(true)
                  return
                }
                if (
                  keybind.match("input_delete_to_line_start", e) &&
                  input.cursorOffset > 0 &&
                  input.plainText[input.cursorOffset - 1] !== "\n"
                ) {
                  history.append({
                    ...store.prompt,
                    mode: store.mode,
                  })
                }
                if (keybind.match("app_exit", e)) {
                  if (store.prompt.input === "") {
                    await exit()
                    // Don't preventDefault - let textarea potentially handle the event
                    e.preventDefault()
                    return
                  }
                }
                if (e.name === "!" && input.visualCursor.offset === 0) {
                  setStore("placeholder", Math.floor(Math.random() * SHELL_PLACEHOLDERS.length))
                  setStore("mode", "shell")
                  e.preventDefault()
                  return
                }
                if (store.mode === "shell") {
                  if ((e.name === "backspace" && input.visualCursor.offset === 0) || e.name === "escape") {
                    setStore("mode", "normal")
                    e.preventDefault()
                    return
                  }
                }
                if (store.mode === "normal") autocomplete.onKeyDown(e)
                if (!autocomplete.visible) {
                  if (
                    (keybind.match("history_previous", e) && input.cursorOffset === 0) ||
                    (keybind.match("history_next", e) && input.cursorOffset === input.plainText.length)
                  ) {
                    const direction = keybind.match("history_previous", e) ? -1 : 1
                    const item = history.move(direction, input.plainText)

                    if (item) {
                      input.setText(item.input)
                      setStore("prompt", item)
                      setStore("mode", item.mode ?? "normal")
                      restoreExtmarksFromParts(item.parts)
                      e.preventDefault()
                      if (direction === -1) input.cursorOffset = 0
                      if (direction === 1) input.cursorOffset = input.plainText.length
                    }
                    return
                  }

                  if (keybind.match("history_previous", e) && input.visualCursor.visualRow === 0) input.cursorOffset = 0
                  if (keybind.match("history_next", e) && input.visualCursor.visualRow === input.height - 1)
                    input.cursorOffset = input.plainText.length
                }
              }}
              onSubmit={submit}
              onPaste={async (event: PasteEvent) => {
                if (props.disabled) {
                  event.preventDefault()
                  return
                }

                // Normalize line endings at the boundary
                // Windows ConPTY/Terminal often sends CR-only newlines in bracketed paste
                // Replace CRLF first, then any remaining CR
                const normalizedText = event.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
                const pastedContent = normalizedText.trim()
                if (!pastedContent) {
                  command.trigger("prompt.paste")
                  return
                }

                // trim ' from the beginning and end of the pasted content. just
                // ' and nothing else
                const filepath = pastedContent.replace(/^'+|'+$/g, "").replace(/\\ /g, " ")
                const isUrl = /^(https?):\/\//.test(filepath)
                if (!isUrl) {
                  try {
                    const mime = Filesystem.mimeType(filepath)
                    const filename = path.basename(filepath)
                    // Handle SVG as raw text content, not as base64 image
                    if (mime === "image/svg+xml") {
                      event.preventDefault()
                      const content = await Filesystem.readText(filepath).catch(() => {})
                      if (content) {
                        pasteText(content, `[SVG: ${filename ?? "image"}]`)
                        return
                      }
                    }
                    if (mime.startsWith("image/")) {
                      event.preventDefault()
                      const content = await Filesystem.readArrayBuffer(filepath)
                        .then((buffer) => Buffer.from(buffer).toString("base64"))
                        .catch(() => {})
                      if (content) {
                        await pasteImage({
                          filename,
                          mime,
                          content,
                        })
                        return
                      }
                    }
                  } catch {}
                }

                const lineCount = (pastedContent.match(/\n/g)?.length ?? 0) + 1
                if (
                  (lineCount >= 3 || pastedContent.length > 150) &&
                  !sync.data.config.experimental?.disable_paste_summary
                ) {
                  event.preventDefault()
                  pasteText(pastedContent, `[Pasted ~${lineCount} lines]`)
                  return
                }

                // Force layout update and render for the pasted content
                setTimeout(() => {
                  // setTimeout is a workaround and needs to be addressed properly
                  if (!input || input.isDestroyed) return
                  input.getLayoutNode().markDirty()
                  renderer.requestRender()
                }, 0)
              }}
              ref={(r: TextareaRenderable) => {
                input = r
                if (promptPartTypeId === 0) {
                  promptPartTypeId = input.extmarks.registerType("prompt-part")
                }
                props.ref?.(ref)
                setTimeout(() => {
                  // setTimeout is a workaround and needs to be addressed properly
                  if (!input || input.isDestroyed) return
                  input.cursorColor = theme.text
                }, 0)
              }}
              onMouseDown={(r: MouseEvent) => r.target?.focus()}
              focusedBackgroundColor={theme.backgroundElement}
              cursorColor={theme.text}
              syntaxStyle={syntax()}
            />
            <box flexDirection="row" flexShrink={0} paddingTop={1} gap={1} justifyContent="space-between">
              <box flexDirection="row" gap={1}>
                <text fg={highlight()}>{store.mode === "shell" ? "Shell" : Locale.titlecase(selectedAgent())} </text>
                <Show when={store.mode === "normal"}>
                  <box flexDirection="row" gap={1}>
                    <text flexShrink={0} fg={keybind.leader ? theme.textMuted : theme.text}>
                      {selectedModelInfo().model}
                    </text>
                    <box flexDirection="row" gap={1}>
                      <text fg={theme.textMuted}>{selectedModelInfo().provider}</text>
                      <Show when={speech.focused()}>
                        <text fg={theme.textMuted}>·</text>
                        <text
                          fg={speech.active() ? theme.success : theme.textMuted}
                          flexShrink={0}
                          onMouseUp={(event) => {
                            if (event.button !== 0) return
                            event.stopPropagation()
                            speech.toggle()
                          }}
                        >
                          🎙
                        </text>
                        <Show when={speech.state() === "starting"}>
                          <spinner
                            frames={["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]}
                            color={theme.textMuted}
                            interval={80}
                          />
                        </Show>
                      </Show>
                    </box>
                    <For each={badges()}>
                      {(item) => (
                        <>
                          <text fg={theme.textMuted}>·</text>
                          <text>
                            <Show
                              when={item.ultra}
                              fallback={<span style={{ fg: item.fg, bold: item.bold }}>{item.text}</span>}
                            >
                              <For each={Variant.LABEL.split("")}>
                                {(char, index) => <span style={{ fg: ultraColor(index()), bold: true }}>{char}</span>}
                              </For>
                            </Show>
                          </text>
                        </>
                      )}
                    </For>
                  </box>
                </Show>
              </box>
              <text>
                <span style={{ fg: theme.warning, bold: true }}>{perm(autoaccept())}</span>
              </text>
            </box>
          </box>
        </box>
        <box
          height={1}
          border={["left"]}
          borderColor={highlight()}
          customBorderChars={{
            ...EmptyBorder,
            vertical: theme.backgroundElement.a !== 0 ? "╹" : " ",
          }}
        >
          <box
            height={1}
            border={["bottom"]}
            borderColor={theme.backgroundElement}
            customBorderChars={
              theme.backgroundElement.a !== 0
                ? {
                    ...EmptyBorder,
                    horizontal: "▀",
                  }
                : {
                    ...EmptyBorder,
                    horizontal: " ",
                  }
            }
          />
        </box>
        <box flexDirection="row" justifyContent="space-between">
          <Show when={status().type !== "idle" || speech.active()} fallback={<text />}>
            <box
              flexDirection="row"
              gap={1}
              flexGrow={1}
              justifyContent={status().type === "retry" ? "space-between" : "flex-start"}
            >
              <box flexShrink={0} flexDirection="row" gap={1}>
                <box marginLeft={1}>
                  <Show
                    when={kv.get("animations_enabled", true)}
                    fallback={<text fg={speech.active() ? theme.success : theme.textMuted}>[⋯]</text>}
                  >
                    <spinner color={spinnerDef().color} frames={spinnerDef().frames} interval={40} />
                  </Show>
                </box>
                <box flexDirection="row" gap={1} flexShrink={0}>
                  {(() => {
                    const retry = createMemo(() => {
                      const s = status()
                      if (s.type !== "retry") return
                      return s
                    })
                    const message = createMemo(() => {
                      const r = retry()
                      if (!r) return
                      if (r.message.includes("exceeded your current quota") && r.message.includes("gemini"))
                        return "gemini is way too hot right now"
                      if (r.message.length > 80) return r.message.slice(0, 80) + "..."
                      return r.message
                    })
                    const isTruncated = createMemo(() => {
                      const r = retry()
                      if (!r) return false
                      return r.message.length > 120
                    })
                    const [seconds, setSeconds] = createSignal(0)
                    onMount(() => {
                      const timer = setInterval(() => {
                        const next = retry()?.next
                        if (next) setSeconds(Math.round((next - Date.now()) / 1000))
                      }, 1000)

                      onCleanup(() => {
                        clearInterval(timer)
                      })
                    })
                    const handleMessageClick = () => {
                      const r = retry()
                      if (!r) return
                      if (isTruncated()) {
                        DialogAlert.show(dialog, "Retry Error", r.message)
                      }
                    }

                    const retryText = () => {
                      const r = retry()
                      if (!r) return ""
                      const baseMessage = message()
                      const truncatedHint = isTruncated() ? " (click to expand)" : ""
                      const duration = formatDuration(seconds())
                      const retryInfo = ` [retrying ${duration ? `in ${duration} ` : ""}attempt #${r.attempt}]`
                      return baseMessage + truncatedHint + retryInfo
                    }

                    return (
                      <Show when={retry()}>
                        <box onMouseUp={handleMessageClick}>
                          <text fg={theme.error}>{retryText()}</text>
                        </box>
                      </Show>
                    )
                  })()}
                </box>
              </box>
              <Show when={status().type !== "idle"}>
                <text fg={store.interrupt > 0 ? theme.primary : theme.text}>
                  esc{" "}
                  <span style={{ fg: store.interrupt > 0 ? theme.primary : theme.textMuted }}>
                    {store.interrupt > 0 ? "again to interrupt" : "interrupt"}
                  </span>
                </text>
              </Show>
            </box>
          </Show>
          <Show when={status().type !== "retry"}>
            <box gap={2} flexDirection="row">
              <Switch>
                <Match when={store.mode === "normal"}>
                  <Show when={local.model.variant.list().length > 0}>
                    <text fg={theme.text}>
                      {keybind.print("variant_cycle")} <span style={{ fg: theme.textMuted }}>variants</span>
                    </text>
                  </Show>
                  <text fg={theme.text}>
                    {keybind.print("memory_cycle")} <span style={{ fg: theme.textMuted }}>memory</span>
                  </text>
                  <text fg={theme.text}>
                    {keybind.print("command_list")} <span style={{ fg: theme.textMuted }}>commands</span>
                  </text>
                </Match>
                <Match when={store.mode === "shell"}>
                  <text fg={theme.text}>
                    esc <span style={{ fg: theme.textMuted }}>exit shell mode</span>
                  </text>
                </Match>
              </Switch>
            </box>
          </Show>
        </box>
      </box>
    </>
  )
}
