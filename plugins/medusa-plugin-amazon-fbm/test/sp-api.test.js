"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { createServer } = require("../../../mock/amazon-fbm/server")
const { createClient } = require("../src/sp-api")

const scratchRoot = require("node:fs").mkdtempSync(path.join(os.tmpdir(), "amazon-fbm-transport-"))
async function fixture(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(scratchRoot, "state-"))
  const server = createServer({ dataDir })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}`
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return { server, dataDir, endpoint, client: createClient({ endpoint, retry_base_ms: 1, ...options }) }
}
async function control(endpoint, action, body = {}) {
  const response = await fetch(`${endpoint}/__mock/${action}`, {
    method: "POST", headers: { "content-type": "application/json", "x-mock-control-key": "mock-control" }, body: JSON.stringify(body),
  })
  assert.equal(response.status, 200)
  return response.json()
}

test("mock-backed client pages nonpersonal orders and offers using current official shapes", async t => {
  const { client } = await fixture(t)
  const orders = await client.orders("market-1", "2020-01-01T00:00:00.000Z")
  assert.equal(orders.length, 2)
  assert.deepEqual(orders[0].lines[0], { amazon_order_item_id: "item-1", seller_sku: "SKU-EXACT-1", ordered_units: 2, shipped_units: 0, confirmed_canceled_units: 0 })
  assert.equal(orders[0].status, "unshipped")
  assert.deepEqual(orders[0].total, { amount: "25.00", currency: "EUR" })
  assert.equal(JSON.stringify(orders).includes("Synthetic Buyer"), false)
  assert.equal(JSON.stringify(orders).includes("buyerEmail"), false)
  assert.deepEqual(await client.orders("another-market", "2020-01-01T00:00:00Z"), [])
  const offers = await client.offers("market-1")
  assert.equal(offers.length, 2)
  assert.deepEqual(offers[0], { seller_sku: "SKU-EXACT-1", marketplace_id: "market-1", asin: "B000MOCK01", price: { amount: "12.50", currency: "EUR" }, observed_quantity: 10 })
})

process.on("exit", () => { process.stdout.write(`Transport scratch directory (parent cleanup): ${scratchRoot}\n`) })


test("customer details are transient, missing billing stays null and denial does not break summaries", async t => {
  const { endpoint, client } = await fixture(t)
  const detail = await client.customer("111-0000000-0000001")
  assert.equal(detail.buyer.name, "Synthetic Buyer")
  assert.equal(detail.recipient, "Synthetic Recipient")
  assert.equal(detail.delivery_address.line1, "1 Example Road")
  assert.equal(detail.billing_address, null)
  assert.deepEqual(detail.availability, { buyer: "available", recipient: "available", delivery_address: "available", billing_address: "not_available" })
  await control(endpoint, "scenario", { kind: "pii_denied" })
  await assert.rejects(client.customer("111-0000000-0000001"), error => error.code === "amazon_not_authorized" && !JSON.stringify(error).includes("Synthetic"))
  assert.equal((await client.orders("market-1", "2020-01-01T00:00:00Z")).length, 2)
  await control(endpoint, "scenario", { kind: "pii_ineligible" })
  const absent = await client.customer("111-0000000-0000001")
  assert.equal(absent.buyer, null)
  assert.equal(absent.delivery_address, null)
  assert.equal(absent.billing_address, null)
})

test("client isolates destinations and credentials and exposes only availability writes", () => {
  for (const options of [
    { endpoint: "https://sellingpartnerapi-eu.amazon.com" },
    { endpoint: "http://example.invalid" },
    { endpoint: "http://127.0.0.1:4010/other" },
    { environment: "live" },
    { environment: "live", endpoint: "http://sellingpartnerapi-eu.amazon.com" },
    { environment: "live", endpoint: "https://sellingpartnerapi-eu.amazon.com.evil.invalid" },
    { environment: "live", endpoint: "https://sellingpartnerapi-eu.amazon.com", client_id: "mock-client", client_secret: "mock-secret", refresh_token: "mock-refresh", seller_id: "seller-test" },
    { environment: "mock", client_secret: "live-secret-must-never-be-sent" },
  ]) assert.throws(() => createClient(options), error => error.code === "invalid_amazon_configuration" && !error.message.includes("secret"))
  assert.deepEqual(Object.keys(createClient()), ["orders", "offers", "listing", "setQuantity", "customer"])
})

test("client recovers expired authentication and transient faults but bounds retries with redacted errors", async t => {
  const { endpoint, client } = await fixture(t)
  await client.offers("market-1")
  await control(endpoint, "expire-tokens")
  assert.equal((await client.offers("market-1")).length, 2)
  for (const kind of ["throttle", "server_error"]) {
    await control(endpoint, "scenario", { kind, count: 1 })
    assert.equal((await client.orders("market-1", "2020-01-01T00:00:00Z")).length, 2)
    await control(endpoint, "scenario", { kind, count: 3 })
    await assert.rejects(client.orders("market-1", "2020-01-01T00:00:00Z"), error => {
      assert.equal(error.code, kind === "throttle" ? "amazon_throttled" : "amazon_unavailable")
      assert.equal(/synthetic@example|mock-secret|DO_NOT_LEAK/.test(String(error) + JSON.stringify(error)), false)
      return true
    })
  }
  await control(endpoint, "scenario", { kind: "throttle", retry_after: 99 })
  await assert.rejects(client.offers("market-1"), { code: "amazon_throttled" })
})

test("pending missing fields do not invent SKU, units or money and cancellation requests never restore units", async t => {
  const { endpoint, client } = await fixture(t)
  await control(endpoint, "cancel", { order_id: "111-0000000-0000001", confirmed: false })
  let orders = await client.orders("market-1", "2020-01-01T00:00:00Z")
  assert.equal(orders[0].status, "unshipped")
  assert.equal(orders[0].lines[0].confirmed_canceled_units, 0)
  await control(endpoint, "cancel", { order_id: "111-0000000-0000001", confirmed: true })
  orders = await client.orders("market-1", "2020-01-01T00:00:00Z")
  assert.equal(orders[0].status, "canceled")
  assert.equal(orders[0].lines[0].confirmed_canceled_units, 2)
  await control(endpoint, "scenario", { kind: "missing_fields" })
  orders = await client.orders("market-1", "2020-01-01T00:00:00Z")
  assert.equal(orders[0].total, null)
  assert.deepEqual(orders[0].lines[0], { amazon_order_item_id: "item-1", seller_sku: null, ordered_units: null, shipped_units: 0, confirmed_canceled_units: 0 })
})

test("duplicate pagination cannot loop forever and configured page bounds fail closed", async t => {
  const { endpoint, client } = await fixture(t, { max_pages: 3 })
  await control(endpoint, "scenario", { kind: "duplicate_pages" })
  await assert.rejects(client.orders("market-1", "2020-01-01T00:00:00Z"), { code: "amazon_pagination_loop" })
  await control(endpoint, "scenario", { kind: null })
  const limited = createClient({ endpoint, max_pages: 1 })
  await assert.rejects(limited.offers("market-1"), { code: "amazon_pagination_limit" })
})

test("timeouts are bounded and requests do not forward secrets in errors", async t => {
  // The timeout must stay well above an ordinary read under suite load and well below the delay.
  const { endpoint, client } = await fixture(t, { request_timeout_ms: 500, max_retries: 0 })
  // Establish authentication before timing a synthetic provider timeout.
  await client.offers("market-1")
  await control(endpoint, "scenario", { kind: "timeout", count: 1, delay_ms: 1500 })
  await assert.rejects(client.offers("market-1"), error => error.code === "amazon_timeout" && error.message === "Amazon read failed.")
  assert.equal((await client.offers("market-1")).length, 2)
})

test("persistent synthetic sales survive restart and reset restores original offers", async t => {
  const { endpoint, server, dataDir, client } = await fixture(t)
  await control(endpoint, "sale", { seller_sku: "SKU-EXACT-1", units: 3, order_id: "111-0000000-0000003" })
  assert.equal((await client.offers("market-1"))[0].observed_quantity, 7)
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
  const restarted = createServer({ dataDir })
  await new Promise(resolve => restarted.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => { restarted.close(resolve); restarted.closeAllConnections() }))
  const endpoint2 = `http://127.0.0.1:${restarted.address().port}`
  const restored = createClient({ endpoint: endpoint2 })
  assert.equal((await restored.orders("market-1", "2020-01-01T00:00:00Z")).length, 3)
  assert.equal((await restored.offers("market-1"))[0].observed_quantity, 7)
  await control(endpoint2, "reset")
  assert.equal((await restored.orders("market-1", "2020-01-01T00:00:00Z")).length, 2)
  assert.equal((await restored.offers("market-1"))[0].observed_quantity, 10)
})

test("mock HTTP rejects unauthenticated reads and unprotected controls and returns no-store PII", async t => {
  const { endpoint } = await fixture(t)
  assert.equal((await fetch(`${endpoint}/orders/2026-01-01/orders`)).status, 401)
  assert.equal((await fetch(`${endpoint}/__mock/reset`, { method: "POST" })).status, 403)
  const tokenResponse = await fetch(`${endpoint}/auth/o2/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", client_id: "mock-client", client_secret: "mock-secret", refresh_token: "wrong" }) })
  assert.equal(tokenResponse.status, 401)
  const auth = await fetch(`${endpoint}/auth/o2/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", client_id: "mock-client", client_secret: "mock-secret", refresh_token: "mock-refresh" }) }).then(r => r.json())
  const response = await fetch(`${endpoint}/orders/2026-01-01/orders/111-0000000-0000001?includedData=BUYER,RECIPIENT`, { headers: { "x-amz-access-token": auth.access_token } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  const result = await response.json()
  assert.equal(result.order.buyer.buyerName, "Synthetic Buyer")
  assert.equal(result.order.recipient.deliveryAddress.addressLine1, "1 Example Road")
})

test("mock delayed listing acceptance persists even when the accepting HTTP response times out", async t => {
  const { endpoint, client } = await fixture(t)
  const auth = await fetch(`${endpoint}/auth/o2/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", client_id: "mock-client", client_secret: "mock-secret", refresh_token: "mock-refresh" }) }).then(r => r.json())
  await control(endpoint, "scenario", { kind: "timeout_after_acceptance", delay_ms: 100 })
  const patch = fetch(`${endpoint}/listings/2021-08-01/items/seller-test/SKU-EXACT-1?marketplaceIds=market-1`, {
    method: "PATCH", signal: AbortSignal.timeout(20), headers: { "content-type": "application/json", "x-amz-access-token": auth.access_token },
    body: JSON.stringify({ productType: "PRODUCT", patches: [{ op: "replace", path: "/attributes/fulfillment_availability", value: [{ fulfillment_channel_code: "DEFAULT", quantity: 3 }] }] }),
  })
  await assert.rejects(patch)
  // The mock applies the accepted write after its delay; poll instead of a fixed sleep.
  let observed
  for (let i = 0; i < 40 && observed !== 3; i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
    observed = (await client.offers("market-1"))[0].observed_quantity
  }
  assert.equal(observed, 3)
})

test("permanent OAuth rejection is never retried as an expired provider access token", async t => {
  let calls = 0
  const provider = require("node:http").createServer((req, res) => {
    calls++
    req.resume()
    res.writeHead(401, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "invalid_client", error_description: "DO_NOT_LEAK" }))
  })
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => { provider.close(resolve); provider.closeAllConnections() }))
  const client = createClient({ endpoint: `http://127.0.0.1:${provider.address().port}` })
  await assert.rejects(client.offers("market-1"), { code: "amazon_not_authorized" })
  assert.equal(calls, 1)
})

test("listing reads live FBM availability and setQuantity patches only that channel with authentication", async t => {
  const { endpoint, server, client } = await fixture(t)
  await control(endpoint, "publication", { delay_ms: 0 })
  const patches = []
  server.on("request", req => {
    if (req.method !== "PATCH") return
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => patches.push({ url: req.url, token: req.headers["x-amz-access-token"], body: JSON.parse(body) }))
  })
  assert.deepEqual(await client.listing("market-1", "SKU-EXACT-1"), { seller_sku: "SKU-EXACT-1", quantity: 10, product_type: "PRODUCT", issues: [] })
  assert.deepEqual(await client.setQuantity("market-1", "SKU-EXACT-1", 4, "PRODUCT"), { status: "ACCEPTED", issues: [] })
  assert.equal(patches.length, 1)
  assert.equal(patches[0].url, "/listings/2021-08-01/items/seller-test/SKU-EXACT-1?marketplaceIds=market-1")
  assert.match(patches[0].token, /^mock-access-/)
  assert.deepEqual(patches[0].body, { productType: "PRODUCT", patches: [{ op: "replace", path: "/attributes/fulfillment_availability", value: [{ fulfillment_channel_code: "DEFAULT", quantity: 4 }] }] })
  assert.equal((await client.listing("market-1", "SKU-EXACT-1")).quantity, 4)
  await assert.rejects(client.listing("market-1", "NOPE"), { status: 404 })
  await assert.rejects(client.setQuantity("market-1", "SKU-EXACT-1", -1), { code: "invalid_amazon_input" })
})

test("availability writes are never retried inside the client and failures expose no secrets", async t => {
  // Wide margins: a loaded host must not turn a fast 500 into a client timeout.
  const { endpoint, server, client } = await fixture(t, { request_timeout_ms: 300 })
  await client.listing("market-1", "SKU-EXACT-1")
  let calls = 0
  server.on("request", req => { if (req.method === "PATCH") calls++ })
  for (const [kind, extra, expected] of [
    ["throttle", { retry_after: 7 }, { code: "amazon_throttled", status: 429, retry_after_ms: 7000 }],
    ["server_error", {}, { code: "amazon_unavailable", status: 500 }],
    ["timeout", { delay_ms: 900 }, { code: "amazon_timeout" }],
  ]) {
    await control(endpoint, "scenario", { kind, method: "PATCH", count: 3, ...extra })
    calls = 0
    await assert.rejects(client.setQuantity("market-1", "SKU-EXACT-1", 4), error => {
      for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value, `${kind}.${key}`)
      assert.equal(/synthetic@example|mock-secret|mock-access|DO_NOT_LEAK|127\.0\.0\.1/.test(String(error) + error.stack?.split("\n")[0] + JSON.stringify(error)), false)
      return true
    })
    assert.equal(calls, 1, kind)
  }
})
