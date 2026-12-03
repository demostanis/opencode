import { expect, test } from "bun:test"
import { Database as SQLite } from "bun:sqlite"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionGoal } from "../../src/session/goal"
import { SessionTable } from "../../src/session/session.sql"
import { Database, eq } from "../../src/storage/db"
import { tmpdir } from "../fixture/fixture"

async function setup(fn: () => Promise<void>) {
  await using tmp = await tmpdir()
  await Instance.provide({ directory: tmp.path, fn })
}

test("stores independent goals with the session lifecycle", () =>
  setup(async () => {
    const root = await Session.create({})
    const child = await Session.create({ parentID: root.id })
    const other = await Session.create({})
    expect(await SessionGoal.get(root.id)).toBeUndefined()
    expect(await SessionGoal.pause(root.id)).toBeUndefined()
    expect(await SessionGoal.clear(root.id)).toBe(false)

    await SessionGoal.set(root.id, "Root objective")
    await SessionGoal.set(child.id, "Child objective")
    const goal = await SessionGoal.set(other.id, "Unrelated objective")
    using db = new SQLite(Database.Path, { readonly: true })
    expect(db.query("SELECT objective, status, revision FROM session_goal WHERE session_id = ?").get(other.id)).toEqual(
      goal,
    )

    await Session.remove(root.id)
    expect(await SessionGoal.get(root.id)).toBeUndefined()
    expect(await SessionGoal.get(child.id)).toBeUndefined()
    expect(await SessionGoal.get(other.id)).toEqual(goal)
    await expect(SessionGoal.set(root.id, "Cannot recreate an orphan")).rejects.toThrow()
    expect(await SessionGoal.get(root.id)).toBeUndefined()

    Database.use((db) => db.delete(SessionTable).where(eq(SessionTable.id, other.id)).run())
    expect(await SessionGoal.get(other.id)).toBeUndefined()
  }))

test("enforces transitions and replaces a complete goal with an active one", () =>
  setup(async () => {
    const { id } = await Session.create({})
    const goal = await SessionGoal.set(id, "Keep\nformatting")
    expect(goal).toMatchObject({ objective: "Keep\nformatting", status: "active" })
    await expect(SessionGoal.set(id, " \n ")).rejects.toThrow("Goal objective must not be blank")
    expect(await SessionGoal.get(id)).toEqual(goal)
    expect(await SessionGoal.resume(id)).toBeUndefined()

    const paused = await SessionGoal.pause(id, goal.revision)
    expect(paused).toMatchObject({ objective: goal.objective, status: "paused" })
    expect(await SessionGoal.pause(id)).toBeUndefined()
    expect(await SessionGoal.complete(id)).toBeUndefined()
    expect(await SessionGoal.get(id)).toEqual(paused)

    const resumed = await SessionGoal.resume(id)
    expect(resumed).toMatchObject({ objective: goal.objective, status: "active" })
    const done = await SessionGoal.complete(id, resumed!.revision)
    expect(done).toMatchObject({ objective: goal.objective, status: "complete" })
    expect(await SessionGoal.complete(id)).toBeUndefined()
    expect(await SessionGoal.pause(id)).toBeUndefined()
    expect(await SessionGoal.resume(id)).toBeUndefined()
    expect(await SessionGoal.get(id)).toEqual(done)

    const replacement = await SessionGoal.set(id, "New objective")
    expect(replacement).toMatchObject({ objective: "New objective", status: "active" })
    expect(replacement.revision).not.toBe(done!.revision)
    expect(await SessionGoal.clear(id)).toBe(true)
    expect(await SessionGoal.get(id)).toBeUndefined()
    expect(await SessionGoal.clear(id)).toBe(false)
    await Session.remove(id)
  }))

test("only one guarded mutation wins and stale revisions cannot mutate a new goal", () =>
  setup(async () => {
    const { id } = await Session.create({})
    const goal = await SessionGoal.set(id, "Same objective")
    const [paused, done] = await Promise.all([
      SessionGoal.pause(id, goal.revision),
      SessionGoal.complete(id, goal.revision),
    ])
    expect(paused).toMatchObject({ status: "paused" })
    expect(done).toBeUndefined()
    expect(await SessionGoal.resume(id, goal.revision)).toBeUndefined()
    const current = await SessionGoal.resume(id, paused!.revision)
    expect(current).toMatchObject({ status: "active" })
    expect(await SessionGoal.complete(id, goal.revision)).toBeUndefined()
    expect(await SessionGoal.clear(id, goal.revision)).toBe(false)
    expect(await SessionGoal.clear(id, current!.revision)).toBe(true)
    const replacement = await SessionGoal.set(id, goal.objective)
    expect(await SessionGoal.complete(id, current!.revision)).toBeUndefined()
    expect(await SessionGoal.clear(id, current!.revision)).toBe(false)
    const latest = await SessionGoal.set(id, replacement.objective)
    expect(await SessionGoal.complete(id, replacement.revision)).toBeUndefined()
    expect(await SessionGoal.get(id)).toEqual(latest)
    await Session.remove(id)
  }))
