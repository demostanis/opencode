import { createMemo, createResource, type Accessor } from "solid-js"
import { useSDK } from "@tui/context/sdk"

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })

export function useCost(session: Accessor<string | undefined>) {
  const sdk = useSDK()
  const [spend, { refetch }] = createResource(session, async (id) => {
    const response = await sdk.client.session.cost({ sessionID: id }).catch(() => undefined)
    return { id, value: response?.data }
  })
  sdk.event.on("message.updated", ({ properties: { info } }) => {
    if (info.sessionID === session() && info.role === "assistant") void refetch()
  })
  sdk.event.on("message.removed", ({ properties }) => {
    if (properties.sessionID === session()) void refetch()
  })
  return createMemo(() => {
    const result = spend()
    return result && result.id === session() && typeof result.value === "number" ? usd.format(result.value) : "--"
  })
}
