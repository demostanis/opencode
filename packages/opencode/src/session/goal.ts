import { randomUUID } from "node:crypto"
import { and, Database, eq } from "../storage/db"
import type { SessionID } from "./schema"
import { GoalTable } from "./session.sql"

export namespace SessionGoal {
  const fields = {
    objective: GoalTable.objective,
    status: GoalTable.status,
    revision: GoalTable.revision,
  }

  export type Info = Pick<typeof GoalTable.$inferSelect, keyof typeof fields>

  export async function get(id: SessionID): Promise<Info | undefined> {
    return Database.use((db) => db.select(fields).from(GoalTable).where(eq(GoalTable.session_id, id)).get())
  }

  export async function set(id: SessionID, objective: string): Promise<Info> {
    if (!objective.trim()) throw new Error("Goal objective must not be blank")
    const goal = { objective, status: "active" as const, revision: randomUUID() }
    Database.use((db) =>
      db
        .insert(GoalTable)
        .values({ session_id: id, ...goal })
        .onConflictDoUpdate({ target: GoalTable.session_id, set: goal })
        .run(),
    )
    return goal
  }

  export async function pause(id: SessionID, revision?: string): Promise<Info | undefined> {
    return transition(id, "active", "paused", revision)
  }

  export async function resume(id: SessionID, revision?: string): Promise<Info | undefined> {
    return transition(id, "paused", "active", revision)
  }

  export async function complete(id: SessionID, revision?: string): Promise<Info | undefined> {
    return transition(id, "active", "complete", revision)
  }

  export async function clear(id: SessionID, revision?: string): Promise<boolean> {
    return Database.use(
      (db) =>
        db.delete(GoalTable).where(match(id, revision)).returning({ id: GoalTable.session_id }).get() !== undefined,
    )
  }

  function match(id: SessionID, revision?: string) {
    return and(eq(GoalTable.session_id, id), revision === undefined ? undefined : eq(GoalTable.revision, revision))
  }

  function transition(id: SessionID, from: Info["status"], to: Info["status"], revision?: string) {
    return Database.use((db) =>
      db
        .update(GoalTable)
        .set({ status: to, revision: randomUUID() })
        .where(and(match(id, revision), eq(GoalTable.status, from)))
        .returning(fields)
        .get(),
    )
  }
}
