import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Instance } from "@/project/instance"
import { SessionID } from "./schema"
import z from "zod"
import { Active } from "./active"
import { Log } from "@/util/log"

export namespace SessionStatus {
  export const WorkerPhase = z.enum(["running", "pursuing"])
  export type WorkerPhase = z.infer<typeof WorkerPhase>

  export const Info = z
    .union([
      z.object({
        type: z.literal("idle"),
      }),
      z.object({
        type: z.literal("retry"),
        attempt: z.number(),
        message: z.string(),
        next: z.number(),
        goal: WorkerPhase.optional(),
      }),
      z.object({
        type: z.literal("busy"),
        goal: z.enum([...WorkerPhase.options, "reviewing"]).optional(),
      }),
    ])
    .meta({
      ref: "SessionStatus",
    })
  export type Info = z.infer<typeof Info>

  export const Event = {
    Status: BusEvent.define(
      "session.status",
      z.object({
        sessionID: SessionID.zod,
        status: Info,
      }),
    ),
    // deprecated
    Idle: BusEvent.define(
      "session.idle",
      z.object({
        sessionID: SessionID.zod,
      }),
    ),
  }

  const state = Instance.state(() => {
    const data: Record<string, Info> = {}
    return data
  })

  export function get(sessionID: SessionID) {
    return (
      state()[sessionID] ?? {
        type: "idle",
      }
    )
  }

  export function list() {
    return state()
  }

  export function set(sessionID: SessionID, status: Info) {
    if (status.type === "idle") delete state()[sessionID]
    else state()[sessionID] = status
    Active.set(sessionID, status.type !== "idle")?.catch((err) =>
      Log.Default.warn("failed to update synced session activity", { sessionID, error: String(err) }),
    )
    Bus.publish(Event.Status, {
      sessionID,
      status,
    })
    if (status.type === "idle") {
      // deprecated
      Bus.publish(Event.Idle, {
        sessionID,
      })
    }
  }
}
