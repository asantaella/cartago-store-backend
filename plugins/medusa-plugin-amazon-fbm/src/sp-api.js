"use strict"

// Orders v2026-01-01 / Listings Items v2021-08-01 adapter. The only write is
// the FBM availability of an existing listing.
// Never propagate provider bodies, request URLs, headers, or fetch error causes.
function failure(code, status = 503) {
  const error = new Error("Amazon read failed.")
  error.code = code
  error.status = status
  return error
}
function createClient(options = {}) {
  const environment = options.environment || "mock"
  const endpoint = options.endpoint || (environment === "mock" ? "http://127.0.0.1:4010" : "")
  let base
  try { base = new URL(endpoint) } catch { throw failure("invalid_amazon_configuration", 400) }
  const liveHosts = ["sellingpartnerapi-na.amazon.com", "sellingpartnerapi-eu.amazon.com", "sellingpartnerapi-fe.amazon.com"]
  const localHosts = ["127.0.0.1", "localhost", "[::1]", "amazon-fbm-mock"]
  if (base.username || base.password || base.pathname !== "/" || base.search || base.hash ||
      (environment === "mock" ? base.protocol !== "http:" || !localHosts.includes(base.hostname) :
        environment !== "live" || base.protocol !== "https:" || base.port || !liveHosts.includes(base.hostname))) {
    throw failure("invalid_amazon_configuration", 400)
  }
  const credentials = {}
  for (const [field, fallback] of Object.entries({ seller_id: "seller-test", client_id: "mock-client", client_secret: "mock-secret", refresh_token: "mock-refresh" })) {
    credentials[field] = options[field] || (environment === "mock" ? fallback : "")
    if (typeof credentials[field] !== "string" || !credentials[field] || (environment === "mock" && credentials[field] !== fallback) ||
        (environment === "live" && (credentials[field].startsWith("mock-") || credentials[field] === "seller-test"))) {
      throw failure("invalid_amazon_configuration", 400)
    }
  }
  const numberOption = (key, fallback, min, max) => {
    const n = options[key] ?? fallback
    if (!Number.isInteger(n) || n < min || n > max) throw failure("invalid_amazon_configuration", 400)
    return n
  }
  const timeout = numberOption("request_timeout_ms", 5000, 1, 120000)
  const retries = numberOption("max_retries", 2, 0, 5)
  const retryBase = numberOption("retry_base_ms", 100, 0, 10000)
  const maxDelay = numberOption("max_retry_delay_ms", 10000, 0, 120000)
  const maxPages = numberOption("max_pages", 100, 1, 1000)
  let token = null
  let tokenExpires = 0
  let refreshing = null

  // `limit` is zero for writes: the caller must read back before sending again.
  async function request(url, init = {}, limit = retries) {
    for (let attempt = 0; attempt <= limit; attempt++) {
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), timeout)
      let retryDelay
      try {
        const response = await fetch(url, { ...init, redirect: "error", signal: abort.signal })
        // Bound both the response and body read by the same deadline.
        if (response.ok) return await response.json()
        const status = response.status
        const retryAfter = response.headers.get("retry-after")
        await response.body?.cancel()
        if (![429, 500, 502, 503, 504].includes(status) || attempt === limit) {
          const error = failure(status === 401 || status === 403 ? "amazon_not_authorized" : status === 429 ? "amazon_throttled" : "amazon_unavailable", status)
          const seconds = Number(retryAfter)
          if (status === 429 && retryAfter != null && Number.isFinite(seconds) && seconds >= 0) error.retry_after_ms = seconds * 1000
          throw error
        }
        retryDelay = retryAfter == null ? null : /^\d+(?:\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now())
        // A long provider delay must not be shortened into an early retry.
        if (retryDelay != null && (!Number.isFinite(retryDelay) || retryDelay > maxDelay)) throw failure("amazon_throttled", status)
      } catch (error) {
        if (error.code && error.status) throw error
        if (attempt === limit) throw failure(abort.signal.aborted ? "amazon_timeout" : "amazon_unavailable")
      } finally { clearTimeout(timer) }
      const delay = retryDelay ?? Math.min(maxDelay, retryBase * 2 ** attempt + Math.floor(Math.random() * retryBase))
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
  async function accessToken() {
    if (token && Date.now() < tokenExpires) return token
    if (!refreshing) {
      refreshing = (async () => {
        const form = new URLSearchParams({ grant_type: "refresh_token", client_id: credentials.client_id, client_secret: credentials.client_secret, refresh_token: credentials.refresh_token })
        const body = await request(environment === "mock" ? new URL("/auth/o2/token", base) : "https://api.amazon.com/auth/o2/token", {
          method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form,
        })
        if (typeof body.access_token !== "string" || !body.access_token || !Number.isFinite(body.expires_in) || body.expires_in <= 0) throw failure("amazon_invalid_response")
        token = body.access_token
        tokenExpires = Date.now() + Math.max(0, body.expires_in - 30) * 1000
        return token
      })().finally(() => { refreshing = null })
    }
    return refreshing
  }
  async function read(path, query, init = {}, limit) {
    const url = new URL(path, base)
    url.search = new URLSearchParams(query)
    for (let attempt = 0; attempt < 2; attempt++) {
      const access = await accessToken()
      try { return await request(url, { ...init, headers: { ...init.headers, "x-amz-access-token": access, accept: "application/json" }, cache: "no-store" }, limit) }
      catch (error) {
        if (error.status !== 401 || attempt) throw error
        token = null
      }
    }
  }
  async function pages(path, query, field, tokenParameter) {
    const results = []
    const seen = new Set()
    for (let page = 0; page < maxPages; page++) {
      const body = await read(path, query)
      if (!Array.isArray(body[field])) throw failure("amazon_invalid_response")
      results.push(...body[field])
      const next = body.pagination?.nextToken
      if (!next) return results
      if (typeof next !== "string" || seen.has(next)) throw failure("amazon_pagination_loop")
      seen.add(next)
      query = { ...query, [tokenParameter]: next }
    }
    throw failure("amazon_pagination_limit")
  }
  const id = value => {
    if (typeof value !== "string" || !value || value.length > 255) throw failure("invalid_amazon_input", 400)
    return value
  }
  const units = (value, fallback) => value == null ? fallback : Number.isSafeInteger(value) && value >= 0 ? value : (() => { throw failure("amazon_invalid_response") })()
  const money = value => {
    if (value == null) return null
    const amount = String(value.amount)
    if (!/^\d+(?:\.\d+)?$/.test(amount) || !/^[A-Z]{3}$/.test(value.currencyCode)) throw failure("amazon_invalid_response")
    return { amount, currency: value.currencyCode }
  }
  const listingPath = sku => `/listings/2021-08-01/items/${encodeURIComponent(credentials.seller_id)}/${encodeURIComponent(id(sku))}`
  const listingIssues = list => (Array.isArray(list) ? list : []).map(i => ({ code: String(i.code).slice(0, 100), severity: i.severity === "ERROR" ? "ERROR" : "WARNING" }))
  return {
    async orders(marketplaceId, cutoffIso) {
      id(marketplaceId)
      if (typeof cutoffIso !== "string" || !/^\d{4}-\d{2}-\d{2}T.*Z$/.test(cutoffIso) || !Number.isFinite(Date.parse(cutoffIso))) throw failure("invalid_amazon_input", 400)
      const rows = await pages("/orders/2026-01-01/orders", { marketplaceIds: marketplaceId, lastUpdatedAfter: cutoffIso, fulfilledBy: "MERCHANT", includedData: "FULFILLMENT,PROCEEDS,CANCELLATION", maxResultsPerPage: "100" }, "orders", "paginationToken")
      const unique = new Map()
      for (const order of rows) {
        if (order.fulfillment?.fulfilledBy !== "MERCHANT" || order.salesChannel?.marketplaceId !== marketplaceId) continue
        if (!order.orderId || !Array.isArray(order.orderItems) || !Number.isFinite(Date.parse(order.createdTime)) || !Number.isFinite(Date.parse(order.lastUpdatedTime))) throw failure("amazon_invalid_response")
        const status = ({ PENDING_AVAILABILITY: "pending", PENDING: "pending", UNSHIPPED: "unshipped", PARTIALLY_SHIPPED: "partially_shipped", SHIPPED: "shipped", CANCELLED: "canceled" })[order.fulfillment.fulfillmentStatus] || "unknown"
        const normalized = {
          amazon_order_id: order.orderId, marketplace_id: marketplaceId, status,
          purchased_at: new Date(order.createdTime).toISOString(), updated_at: new Date(order.lastUpdatedTime).toISOString(), total: money(order.proceeds?.grandTotal),
          lines: order.orderItems.map(item => {
            if (!item.orderItemId) throw failure("amazon_invalid_response")
            const ordered = units(item.quantityOrdered, null)
            const shipped = units(item.fulfillment?.quantityFulfilled, 0)
            return { amazon_order_item_id: item.orderItemId, seller_sku: item.product?.sellerSku ?? null, ordered_units: ordered, shipped_units: shipped,
              confirmed_canceled_units: status === "canceled" && item.cancellation?.cancellationExecution && ordered != null ? Math.max(0, ordered - shipped) : 0 }
          }),
        }
        const previous = unique.get(order.orderId)
        if (!previous || normalized.updated_at >= previous.updated_at) unique.set(order.orderId, normalized)
      }
      return [...unique.values()]
    },
    async offers(marketplaceId) {
      id(marketplaceId)
      const rows = await pages(`/listings/2021-08-01/items/${encodeURIComponent(credentials.seller_id)}`, { marketplaceIds: marketplaceId, includedData: "summaries,offers,fulfillmentAvailability", pageSize: "20" }, "items", "pageToken")
      const unique = new Map()
      for (const item of rows) {
        if (typeof item.sku !== "string" || !item.sku) throw failure("amazon_invalid_response")
        const summary = item.summaries?.find(s => s.marketplaceId === marketplaceId)
        const offer = item.offers?.find(o => o.marketplaceId === marketplaceId && o.offerType === "B2C")
        unique.set(item.sku, { seller_sku: item.sku, marketplace_id: marketplaceId, asin: summary?.asin ?? null, price: money(offer?.price), observed_quantity: units(item.fulfillmentAvailability?.find(a => a.fulfillmentChannelCode === "DEFAULT")?.quantity, null) })
      }
      return [...unique.values()]
    },
    async listing(marketplaceId, sku) {
      const item = await read(listingPath(sku), { marketplaceIds: id(marketplaceId), includedData: "summaries,fulfillmentAvailability,issues" })
      if (item.sku !== sku) throw failure("amazon_invalid_response")
      return { seller_sku: sku, quantity: units(item.fulfillmentAvailability?.find(a => a.fulfillmentChannelCode === "DEFAULT")?.quantity, null),
        product_type: item.summaries?.find(s => s.marketplaceId === marketplaceId)?.productType ?? "PRODUCT", issues: listingIssues(item.issues) }
    },
    // ACCEPTED only means processing; verify through listing().
    async setQuantity(marketplaceId, sku, quantity, productType = "PRODUCT") {
      if (!Number.isSafeInteger(quantity) || quantity < 0) throw failure("invalid_amazon_input", 400)
      const body = await read(listingPath(sku), { marketplaceIds: id(marketplaceId) }, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ productType: id(productType), patches: [{ op: "replace", path: "/attributes/fulfillment_availability", value: [{ fulfillment_channel_code: "DEFAULT", quantity }] }] }),
      }, 0)
      return { status: body.status === "ACCEPTED" ? "ACCEPTED" : "INVALID", issues: listingIssues(body.issues) }
    },
    async customer(amazonOrderId) {
      const result = await read(`/orders/2026-01-01/orders/${encodeURIComponent(id(amazonOrderId))}`, { includedData: "BUYER,RECIPIENT" })
      if (!result.order || result.order.orderId !== amazonOrderId) throw failure("amazon_invalid_response")
      const buyer = result.order.buyer
      const address = result.order.recipient?.deliveryAddress
      return {
        buyer: buyer ? { name: buyer.buyerName ?? null, email: buyer.buyerEmail ?? null, phone: address?.phone ?? null } : null,
        recipient: address?.name ?? null,
        delivery_address: address ? { name: address.name ?? null, line1: address.addressLine1 ?? null, line2: address.addressLine2 ?? null, city: address.city ?? null, region: address.stateOrRegion ?? null, postal_code: address.postalCode ?? null, country_code: address.countryCode ?? null } : null,
        billing_address: null,
        availability: { buyer: buyer ? "available" : "not_available", recipient: address?.name ? "available" : "not_available", delivery_address: address ? "available" : "not_available", billing_address: "not_available" },
        fetched_at: new Date().toISOString(),
      }
    },
  }
}
module.exports = { createClient }
