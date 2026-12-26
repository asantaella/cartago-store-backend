"use strict"
const http = require("node:http")
const fs = require("node:fs")
const path = require("node:path")
const { randomUUID } = require("node:crypto")

// This standalone program contains synthetic data only. It is not a production route.
function seed() {
  const now = new Date().toISOString()
  return { version: 1, scenario: null, pending: [], orders: [1, 2].map(n => ({
    orderId: `111-0000000-000000${n}`, createdTime: now, lastUpdatedTime: now,
    salesChannel: { channelName: "AMAZON", marketplaceId: "market-1" },
    fulfillment: { fulfilledBy: "MERCHANT", fulfillmentStatus: "UNSHIPPED" },
    proceeds: { grandTotal: { amount: "25.00", currencyCode: "EUR" } },
    buyer: { buyerName: "Synthetic Buyer", buyerEmail: "synthetic@example.invalid" },
    recipient: { deliveryAddress: { name: "Synthetic Recipient", addressLine1: "1 Example Road", city: "Madrid", stateOrRegion: "Madrid", postalCode: "28001", countryCode: "ES", phone: "+34000000000" } },
    orderItems: [{ orderItemId: `item-${n}`, quantityOrdered: 2, product: { sellerSku: n === 1 ? "SKU-EXACT-1" : "SKU-UNMATCHED-1" }, fulfillment: { quantityFulfilled: 0, quantityUnfulfilled: 2 } }],
  })), items: [1, 2].map(n => ({
    sku: n === 1 ? "SKU-EXACT-1" : "SKU-UNMATCHED-1",
    summaries: [{ marketplaceId: "market-1", asin: `B000MOCK0${n}`, productType: "PRODUCT", conditionType: "new_new", status: ["BUYABLE"], itemName: `Synthetic item ${n}`, createdDate: now, lastUpdatedDate: now }],
    offers: [{ marketplaceId: "market-1", offerType: "B2C", price: { amount: "12.50", currencyCode: "EUR" } }],
    fulfillmentAvailability: [{ fulfillmentChannelCode: "DEFAULT", quantity: 10 }],
  })) }
}
function createServer({ dataDir = process.env.DATA_DIR || path.join(__dirname, "data"), controlKey = process.env.MOCK_CONTROL_KEY || "mock-control" } = {}) {
  fs.mkdirSync(dataDir, { recursive: true })
  const filename = path.join(dataDir, "state.json")
  let state = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, "utf8")) : seed()
  const save = () => { fs.writeFileSync(`${filename}.tmp`, JSON.stringify(state), { mode: 0o600 }); fs.renameSync(`${filename}.tmp`, filename) }
  save()
  const tokens = new Map()
  const cursors = new Map()
  const respond = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers })
    res.end(JSON.stringify(body))
  }
  const error = (res, status, code) => respond(res, status, { errors: [{ code, message: "Synthetic mock response." }] })
  async function body(req) {
    let raw = ""
    for await (const chunk of req) {
      raw += chunk.toString()
      if (Buffer.byteLength(raw) > 1024 * 1024) throw new Error("invalid_body")
    }
    return raw
  }
  const findItem = (sku, market) => state.items.find(i => i.sku === sku && i.summaries.some(s => s.marketplaceId === market))
  const clone = value => JSON.parse(JSON.stringify(value))
  function select(order, included) {
    const result = clone(order)
    if (!included.includes("BUYER")) delete result.buyer
    if (!included.includes("RECIPIENT")) delete result.recipient
    if (!included.includes("PROCEEDS")) delete result.proceeds
    if (!included.includes("FULFILLMENT")) delete result.fulfillment
    for (const item of result.orderItems) {
      if (!included.includes("FULFILLMENT")) delete item.fulfillment
      if (!included.includes("CANCELLATION")) delete item.cancellation
    }
    if (state.scenario?.kind === "pii_ineligible") { delete result.buyer; delete result.recipient }
    if (state.scenario?.kind === "missing_fields") {
      delete result.proceeds
      delete result.buyer
      delete result.recipient
      for (const item of result.orderItems) { delete item.product; delete item.quantityOrdered }
    }
    return result
  }
  function page(url, rows, tokenParameter) {
    const signature = new URL(url)
    const token = signature.searchParams.get(tokenParameter)
    signature.searchParams.delete(tokenParameter)
    const fingerprint = signature.pathname + signature.search
    const cursor = token ? cursors.get(token) : { index: 0, fingerprint, expires: Date.now() + 86400000 }
    if (!cursor || cursor.fingerprint !== fingerprint || cursor.expires < Date.now()) throw new Error("invalid_page")
    const index = cursor.index
    const result = { rows: rows.slice(index, index + 1) }
    if (index + 1 < rows.length) {
      const next = randomUUID()
      cursors.set(next, { index: state.scenario?.kind === "duplicate_pages" ? index : index + 1, fingerprint, expires: Date.now() + 86400000 })
      // Repeat the same token to demonstrate a provider pagination loop deterministically.
      result.pagination = { nextToken: state.scenario?.kind === "duplicate_pages" && token ? token : next }
    }
    return result
  }
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost")
      if (url.pathname === "/health" && req.method === "GET") return respond(res, 200, { status: "ok", synthetic: true })
      if (url.pathname.startsWith("/__mock/")) {
        if (req.headers["x-mock-control-key"] !== controlKey) return error(res, 403, "Forbidden")
        if (req.method !== "POST") return error(res, 405, "MethodNotAllowed")
        const input = JSON.parse(await body(req) || "{}")
        const action = url.pathname.slice("/__mock/".length)
        if (action === "reset") { state = seed(); tokens.clear(); cursors.clear() }
        else if (action === "scenario") {
          if (input.kind !== null && !["throttle", "server_error", "timeout", "missing_fields", "stale_reads", "duplicate_pages", "pii_denied", "pii_ineligible", "timeout_after_acceptance"].includes(input.kind)) return error(res, 400, "InvalidScenario")
          if ((input.count != null && (!Number.isInteger(input.count) || input.count < 0 || input.count > 100)) || (input.delay_ms != null && (!Number.isInteger(input.delay_ms) || input.delay_ms < 0 || input.delay_ms > 30000))) return error(res, 400, "InvalidScenario")
          if (input.method != null && !["GET", "PATCH"].includes(input.method)) return error(res, 400, "InvalidScenario")
          state.scenario = input.kind ? { ...input, remaining: input.count ?? 1, snapshot: input.kind === "stale_reads" ? clone(state.orders) : null } : null
        } else if (action === "publication") {
          if (!Number.isInteger(input.delay_ms) || input.delay_ms < 0 || input.delay_ms > 600000) return error(res, 400, "InvalidPublication")
          state.publication_delay_ms = input.delay_ms
        } else if (action === "listing") {
          // Adds or replaces one synthetic listing in one marketplace.
          const market = input.marketplace_id || "market-1"
          if (typeof input.seller_sku !== "string" || !input.seller_sku || (input.quantity !== null && (!Number.isSafeInteger(input.quantity) || input.quantity < 0))) return error(res, 400, "InvalidListing")
          const template = seed().items[0]
          const others = state.items.flatMap(i => i.sku !== input.seller_sku ? [i] : i.summaries.some(s => s.marketplaceId !== market) ? [{ ...i, summaries: i.summaries.filter(s => s.marketplaceId !== market) }] : [])
          state.items = others.concat({ ...template, sku: input.seller_sku,
            summaries: [{ ...template.summaries[0], marketplaceId: market }], offers: [{ ...template.offers[0], marketplaceId: market }],
            fulfillmentAvailability: [...(input.other_channels || []), ...(input.quantity === null ? [] : [{ fulfillmentChannelCode: "DEFAULT", quantity: input.quantity }])] })
          state.pending = state.pending.filter(p => p.sku !== input.seller_sku || p.market !== market)
        } else if (action === "expire-tokens") tokens.clear()
        else if (action === "order") {
          const order = input.order
          if (!order?.orderId || !Array.isArray(order.orderItems) || !order.salesChannel?.marketplaceId || !order.fulfillment?.fulfilledBy) return error(res, 400, "InvalidOrder")
          state.orders = state.orders.filter(o => o.orderId !== order.orderId).concat(order)
        } else if (action === "sale") {
          if (typeof input.seller_sku !== "string" || !Number.isSafeInteger(input.units) || input.units < 1) return error(res, 400, "InvalidSale")
          const template = seed().orders[0]
          template.orderId = input.order_id || `111-${String(state.orders.length + 1).padStart(7, "0")}-0000001`
          template.salesChannel.marketplaceId = input.marketplace_id || "market-1"
          template.orderItems[0] = { orderItemId: `item-${randomUUID()}`, quantityOrdered: input.units, product: { sellerSku: input.seller_sku }, fulfillment: { quantityFulfilled: 0, quantityUnfulfilled: input.units } }
          state.orders.push(template)
          const offer = findItem(input.seller_sku, template.salesChannel.marketplaceId)?.fulfillmentAvailability.find(a => a.fulfillmentChannelCode === "DEFAULT")
          if (offer) offer.quantity = Math.max(0, offer.quantity - input.units)
        } else if (action === "cancel") {
          const order = state.orders.find(o => o.orderId === input.order_id)
          if (!order) return error(res, 404, "NotFound")
          order.lastUpdatedTime = new Date().toISOString()
          for (const item of order.orderItems) {
            item.cancellation = input.confirmed === true ? { cancellationExecution: { cancelledBy: "BUYER", cancelReason: "Synthetic cancellation" } } : { cancellationRequest: { requester: "BUYER", cancelReason: "Synthetic request" } }
          }
          if (input.confirmed === true) order.fulfillment.fulfillmentStatus = "CANCELLED"
        } else return error(res, 404, "NotFound")
        save()
        return respond(res, 200, { status: "ok" })
      }
      if (url.pathname === "/auth/o2/token" && req.method === "POST") {
        const form = new URLSearchParams(await body(req))
        if (form.get("grant_type") !== "refresh_token" || form.get("client_id") !== "mock-client" || form.get("client_secret") !== "mock-secret" || form.get("refresh_token") !== "mock-refresh") return error(res, 401, "InvalidCredentials")
        const token = `mock-access-${randomUUID()}`
        tokens.set(token, Date.now() + 3600000)
        return respond(res, 200, { access_token: token, token_type: "bearer", expires_in: 3600 })
      }
      if ((tokens.get(req.headers["x-amz-access-token"]) || 0) < Date.now()) return error(res, 401, "Unauthorized")
      const scenario = state.scenario
      if (scenario?.kind === "pii_denied" && /BUYER|RECIPIENT/.test(url.searchParams.get("includedData") || "")) return error(res, 403, "Forbidden")
      if (scenario?.remaining > 0 && (!scenario.method || scenario.method === req.method) && ["throttle", "server_error", "timeout"].includes(scenario.kind)) {
        scenario.remaining--; save()
        if (scenario.kind === "timeout") { await new Promise(resolve => setTimeout(resolve, scenario.delay_ms ?? 1000)); if (res.destroyed) return }
        else return respond(res, scenario.kind === "throttle" ? 429 : 500, { errors: [{ code: "SyntheticFailure", message: "DO_NOT_LEAK synthetic@example.invalid mock-secret" }] }, { "retry-after": String(scenario.retry_after ?? 0) })
      }
      // Apply delayed synthetic publication on the next read, including after process restart.
      const due = state.pending.filter(p => p.due <= Date.now())
      if (due.length) {
        // Only the patched channels change; others are preserved.
        for (const p of due) {
          const item = findItem(p.sku, p.market)
          if (item) item.fulfillmentAvailability = item.fulfillmentAvailability
            .filter(a => !p.availability.some(n => n.fulfillmentChannelCode === a.fulfillmentChannelCode)).concat(p.availability)
        }
        state.pending = state.pending.filter(p => p.due > Date.now()); save()
      }
      if (req.method === "GET" && url.pathname === "/orders/2026-01-01/orders") {
        if (!url.searchParams.get("lastUpdatedAfter") || !Number.isFinite(Date.parse(url.searchParams.get("lastUpdatedAfter"))) || url.searchParams.get("fulfilledBy") !== "MERCHANT") return error(res, 400, "InvalidInput")
        const orders = scenario?.kind === "stale_reads" ? scenario.snapshot : state.orders
        const rows = orders.filter(o => o.salesChannel.marketplaceId === url.searchParams.get("marketplaceIds") && o.fulfillment.fulfilledBy === "MERCHANT" && Date.parse(o.lastUpdatedTime) >= Date.parse(url.searchParams.get("lastUpdatedAfter")))
        const result = page(url, rows, "paginationToken")
        return respond(res, 200, { orders: result.rows.map(o => select(o, url.searchParams.get("includedData") || "")), ...(result.pagination ? { pagination: result.pagination } : {}) })
      }
      if (req.method === "GET" && url.pathname.startsWith("/orders/2026-01-01/orders/")) {
        const order = state.orders.find(o => o.orderId === decodeURIComponent(url.pathname.slice("/orders/2026-01-01/orders/".length)))
        return order ? respond(res, 200, { order: select(order, url.searchParams.get("includedData") || "") }) : error(res, 404, "NotFound")
      }
      const listings = "/listings/2021-08-01/items/seller-test"
      if (req.method === "GET" && url.pathname.startsWith(`${listings}/`)) {
        const item = findItem(decodeURIComponent(url.pathname.slice(listings.length + 1)), url.searchParams.get("marketplaceIds"))
        return item ? respond(res, 200, { sku: item.sku, summaries: item.summaries, fulfillmentAvailability: item.fulfillmentAvailability, issues: item.issues || [] }) : error(res, 404, "NotFound")
      }
      if (req.method === "GET" && url.pathname === listings) {
        const result = page(url, state.items.filter(i => i.summaries.some(s => s.marketplaceId === url.searchParams.get("marketplaceIds"))), "pageToken")
        return respond(res, 200, { numberOfResults: state.items.length, items: result.rows, ...(result.pagination ? { pagination: result.pagination } : {}) })
      }
      if (req.method === "PATCH" && url.pathname.startsWith(`${listings}/`)) {
        const sku = decodeURIComponent(url.pathname.slice(listings.length + 1))
        const input = JSON.parse(await body(req))
        const market = url.searchParams.get("marketplaceIds")
        if (!findItem(sku, market)) return error(res, 404, "NotFound")
        const patch = input.patches?.[0]
        if (!Array.isArray(input.patches) || input.patches.length !== 1 || patch.op !== "replace" || patch.path !== "/attributes/fulfillment_availability" || !Array.isArray(patch.value) || !patch.value.every(v => v.fulfillment_channel_code === "DEFAULT" && Number.isSafeInteger(v.quantity) && v.quantity >= 0)) return error(res, 400, "InvalidPatch")
        state.pending.push({ sku, market, availability: patch.value.map(v => ({ fulfillmentChannelCode: v.fulfillment_channel_code, quantity: v.quantity })), due: Date.now() + (state.publication_delay_ms ?? 100) })
        if (scenario?.kind === "timeout_after_acceptance" && scenario.remaining > 0) {
          scenario.remaining--; save()
          await new Promise(resolve => setTimeout(resolve, scenario.delay_ms ?? 1000))
          if (res.destroyed) return
        }
        save()
        return respond(res, 200, { sku, status: "ACCEPTED", submissionId: randomUUID(), issues: [] })
      }
      return error(res, 404, "NotFound")
    } catch { if (!res.headersSent) error(res, 400, "InvalidInput"); else res.destroy() }
  })
  server.requestTimeout = 15000
  return server
}
if (require.main === module) {
  const server = createServer()
  server.listen(Number(process.env.PORT || 4010), process.env.HOST || "127.0.0.1", () => process.stdout.write("Synthetic Amazon FBM mock listening.\n"))
}
module.exports = { createServer }
