import NewTotalsService from "../../services/new-totals";
import TotalsService from "../../services/totals";
import { FREE_SHIPPING_EXTRA_MARKER } from "../../utils/free-shipping-extra";
import {
  cartHasFreeShipping,
  syncMethodShippingExtra,
  getShippingMethodAdjustedPrice,
} from "./cart-pricing-helpers";

const freeRule = { rule: { type: "free_shipping" } };
const pctRule = { rule: { type: "percentage" } };

const method = (price: number, data: Record<string, unknown>, amount = 500) =>
  ({
    id: "sm",
    price,
    data,
    shipping_option: { amount },
  } as any);

describe("syncMethodShippingExtra with a free shipping discount", () => {
  it("charges only the surcharge when the coupon zeroed the method (no marker yet)", () => {
    const m = method(0, {});
    expect(syncMethodShippingExtra(m, 300, true)).toBe(true);
    expect(m.price).toBe(300);
    expect(m.data.shipping_extra_total).toBe(300);
    expect(m.data[FREE_SHIPPING_EXTRA_MARKER]).toBe(true);
  });

  it("derives the price from base + extra (not the current price) when the coupon is applied over a synced method", () => {
    const m = method(800, { shipping_extra_total: 300 });
    syncMethodShippingExtra(m, 300, true);
    expect(m.price).toBe(300);
  });

  it("is idempotent", () => {
    const m = method(0, {});
    syncMethodShippingExtra(m, 300, true);
    expect(syncMethodShippingExtra(m, 300, true)).toBe(false);
    expect(m.price).toBe(300);
  });

  it("recomputes the surcharge after the items changed, whatever the price was", () => {
    const m = method(0, { shipping_extra_total: 300, [FREE_SHIPPING_EXTRA_MARKER]: true });
    syncMethodShippingExtra(m, 450, true);
    expect(m.price).toBe(450);
    expect(m.data.shipping_extra_total).toBe(450);
  });

  it("without surcharge the method is simply free and unmarked", () => {
    const m = method(0, {});
    expect(syncMethodShippingExtra(m, 0, true)).toBe(false);
    expect(m.price).toBe(0);
    expect(m.data[FREE_SHIPPING_EXTRA_MARKER]).toBeUndefined();
  });

  it("restores option + extra when the coupon is gone and Medusa restored the option amount", () => {
    const m = method(500, { shipping_extra_total: 300, [FREE_SHIPPING_EXTRA_MARKER]: true });
    expect(syncMethodShippingExtra(m, 300, false)).toBe(true);
    expect(m.price).toBe(800);
    expect(m.data.shipping_extra_total).toBe(300);
    expect(m.data[FREE_SHIPPING_EXTRA_MARKER]).toBeUndefined();
  });

  it("restores option + extra when the coupon is gone and the price is still the surcharge", () => {
    const m = method(300, { shipping_extra_total: 300, [FREE_SHIPPING_EXTRA_MARKER]: true });
    syncMethodShippingExtra(m, 300, false);
    expect(m.price).toBe(800);
  });

  it("never charges a zero-priced option, with or without coupon", () => {
    const withCoupon = method(0, {}, 0);
    expect(syncMethodShippingExtra(withCoupon, 300, true)).toBe(false);
    expect(withCoupon.price).toBe(0);
    const stale = method(300, { shipping_extra_total: 300, [FREE_SHIPPING_EXTRA_MARKER]: true }, 0);
    syncMethodShippingExtra(stale, 300, true);
    expect(stale.price).toBe(0);
    expect(stale.data[FREE_SHIPPING_EXTRA_MARKER]).toBeUndefined();
  });

  it("keeps the previous behavior without coupon", () => {
    const m = method(500, {});
    syncMethodShippingExtra(m, 300, false);
    expect(m.price).toBe(800);
    expect(m.data[FREE_SHIPPING_EXTRA_MARKER]).toBeUndefined();
  });
});

describe("cartHasFreeShipping", () => {
  it("detects free shipping on store carts only", () => {
    expect(cartHasFreeShipping({ id: "c", discounts: [freeRule] } as any)).toBe(true);
    expect(cartHasFreeShipping({ id: "c", discounts: [pctRule] } as any)).toBe(false);
    expect(cartHasFreeShipping({ id: "c" } as any)).toBe(false);
    expect(
      cartHasFreeShipping({ id: "c", type: "draft_order", discounts: [freeRule] } as any),
    ).toBe(false);
  });
});

describe("getShippingMethodAdjustedPrice with the marker", () => {
  it("keeps the surcharge untouched (exempt zones do not divide it)", () => {
    const m = method(300, { shipping_extra_total: 300, [FREE_SHIPPING_EXTRA_MARKER]: true });
    expect(getShippingMethodAdjustedPrice(m)).toBe(300);
  });
});

describe("totals services keep the surcharge only for marked methods", () => {
  const flags = { isFeatureEnabled: () => true };
  const newTotals = new NewTotalsService({
    taxProviderService: {},
    taxCalculationStrategy: {},
    featureFlagRouter: flags,
    manager: {},
  } as any);
  const totals = new TotalsService({
    taxProviderService: {},
    taxCalculationStrategy: {},
    newTotalsService: {},
    featureFlagRouter: flags,
    manager: {},
  } as any);
  const marked = { id: "sm", price: 300, data: { [FREE_SHIPPING_EXTRA_MARKER]: true } } as any;
  const native = { id: "sm", price: 300, data: {} } as any;
  const discounts = [freeRule as any];

  it.each([
    ["legacy", { taxRate: 21 }],
    ["tax lines", {}],
  ])("NewTotalsService (%s)", async (_name, extra) => {
    const run = (m: any) =>
      newTotals.getShippingMethodTotals(m, {
        includeTax: false,
        discounts,
        calculationContext: {} as any,
        ...extra,
      } as any);
    const kept = (await run(marked))["sm"];
    expect(kept.total).toBe(300);
    expect(kept.subtotal).toBe(300);
    const zeroed = (await run(native))["sm"];
    expect(zeroed.total).toBe(0);
    expect(zeroed.subtotal).toBe(0);
  });

  it("TotalsService", async () => {
    const opts = { include_tax: false, calculation_context: { shipping_methods: [] } } as any;
    const cart = { id: "c", discounts } as any;
    expect((await totals.getShippingMethodTotals(marked, cart, opts)).total).toBe(300);
    expect((await totals.getShippingMethodTotals(native, cart, opts)).total).toBe(0);
  });
});

describe("adjustCartShippingExtraOnPost mounted on /store/carts/*", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { adjustCartShippingExtraOnPost } = require("./cart-shipping-extra-on-post");

  const run = async (originalUrl: string) => {
    const originalJson = jest.fn();
    const res: any = { json: originalJson };
    const next = jest.fn();
    // Express gives no ":id" param for a wildcard matcher.
    const req: any = { params: { 0: "cart_1/shipping-methods" }, originalUrl, scope: { resolve: () => ({}) } };
    await adjustCartShippingExtraOnPost(req, res, next);
    return { res, next, originalJson };
  };

  it("hooks the response even though req.params.id is missing", async () => {
    const { res, next, originalJson } = await run("/store/carts/cart_1/shipping-methods");
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.json).not.toBe(originalJson);
  });

  it("leaves /complete alone", async () => {
    const { res, originalJson } = await run("/store/carts/cart_1/complete");
    expect(res.json).toBe(originalJson);
  });
});

describe("payment session sync after a cart mutation", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { adjustCartShippingExtraOnPost } = require("./cart-shipping-extra-on-post");

  type Options = {
    closed?: boolean;
    extra?: number;
    sessions?: Array<Record<string, unknown>>;
    updateSession?: (state: State) => (session: any, cart: any) => Promise<any>;
    type?: string;
    url?: string;
    method?: string;
    sessionAmount?: number;
  };
  type State = { methodPrice: number; remoteAmount: number; sessionAmount: number; readable: boolean };

  // The cart holds one item of 1500 and one shipping method; total = 1500 + shipping.
  const setup = (o: Options = {}) => {
    const state: State = { methodPrice: 500, remoteAmount: 2000, sessionAmount: o.sessionAmount ?? 2000, readable: true };
    const method = { id: "sm", price: 500, data: {}, includes_tax: true, shipping_option: { amount: 500 } };
    const dbCart = {
      id: "c1",
      type: o.type ?? "default",
      items: [{ id: "i", quantity: 1, variant: { shipping_option_price_extra: o.extra ?? 300 } }],
      shipping_methods: [method],
      discounts: [],
      region: { tax_rate: 21 },
    };
    const events: string[] = [];
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const tm: any = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes("AS closed")) return [{ closed: o.closed === true }];
        if (sql.startsWith("UPDATE shipping_method")) {
          if (state.methodPrice === params?.[3]) {
            state.methodPrice = params?.[1] as number;
            events.push("revert");
            return [{ id: params?.[0] }];
          }
          return [];
        }
        return [];
      }),
      getRepository: () => ({
        findOne: async () => dbCart,
        save: async (x: any) => {
          state.methodPrice = x.price;
          events.push("save");
          return x;
        },
      }),
    };
    const manager: any = { transaction: async (fn: any) => fn(tm) };
    const sessions = o.sessions ?? [];
    const sessionView = () => sessions.map((x) => ({ ...x, amount: x.is_selected ? state.sessionAmount : x.amount }));
    const total = () => 1500 + state.methodPrice;
    const defaultUpdate = (st: State) => async (session: any, cart: any) => {
      st.remoteAmount = cart.total;
      st.sessionAmount = cart.total;
      return { ...session, amount: cart.total };
    };
    const updateSession = jest.fn((o.updateSession ?? defaultUpdate)(state));
    const setPaymentSessions = jest.fn();
    const retrieveWithTotals = jest.fn(async (..._args: unknown[]) => ({
      id: "c1",
      type: dbCart.type,
      total: total(),
      region: { currency_code: "eur" },
      items: [],
      shipping_methods: [{ id: "sm", price: state.methodPrice, data: {} }],
      payment_sessions: sessionView(),
    }));
    const resolvers: Record<string, unknown> = {
      manager,
      spanishTaxService: { getTerritoryType: () => "standard", isTaxExemptAddress: () => false },
      cacheService: { invalidate: jest.fn(async () => undefined) },
      productVariantInventoryService: { setVariantAvailability: jest.fn(async () => undefined) },
      cartService: {
        setPaymentSessions,
        retrieveWithTotals: retrieveWithTotals,
      },
      paymentProviderService: {
        updateSession,
        retrieveProvider: () => ({
          retrievePayment: async () => {
            if (!state.readable) throw new Error("provider read is down");
            return {
            id: "pi_1",
            amount: state.remoteAmount,
            currency: "eur",
            status: "requires_payment_method",
            };
          },
        }),
      },
    };
    const run = async () => {
      const req: any = {
        method: o.method ?? "POST",
        originalUrl: o.url ?? "/store/carts/c1/shipping-methods",
        params: {},
        scope: { resolve: (name: string) => resolvers[name] ?? {} },
      };
      let answer: (body: unknown) => void = () => undefined;
      const answered = new Promise<any>((resolve) => (answer = resolve));
      const res: any = {
        statusCode: 200,
        json: jest.fn((body: unknown) => answer(body)),
        status(code: number) {
          this.statusCode = code;
          return this;
        },
      };
      const next = jest.fn(() => events.push("next"));
      await adjustCartShippingExtraOnPost(req, res, next);
      const nativeBody = {
        cart: {
          id: "c1",
          type: dbCart.type,
          total: 2000,
          shipping_methods: [{ id: "sm", price: 500, data: {} }],
          payment_sessions: sessions.map((x) => ({ ...x })),
        },
      };
      if (next.mock.calls.length && !next.mock.calls[0][0]) {
        res.json(nativeBody);
        const body = await answered;
        return { body, next, status: res.statusCode as number };
      }
      return { body: null, next, status: 0 };
    };
    return { run, state, updateSession, setPaymentSessions, queries, events, retrieveWithTotals };
  };

  const selected = (extra: Record<string, unknown> = {}) => ({
    id: "ps",
    amount: 2000,
    provider_id: "stripe",
    is_selected: true,
    is_initiated: true,
    data: { id: "pi_1" },
    ...extra,
  });

  it("never recreates or deletes sessions through setPaymentSessions", async () => {
    const t = setup({ sessions: [selected()] });
    await t.run();
    expect(t.setPaymentSessions).not.toHaveBeenCalled();
  });

  it("updates only the selected session at the provider", async () => {
    const other = selected({ id: "other", is_selected: false, amount: null, data: {} });
    const t = setup({ sessions: [selected(), other] });
    await t.run();
    expect(t.updateSession).toHaveBeenCalledTimes(1);
    expect(t.updateSession.mock.calls[0][0].id).toBe("ps");
  });

  it("without a selected session no provider call is made", async () => {
    const t = setup({ sessions: [selected({ is_selected: false, amount: null })] });
    await t.run();
    expect(t.updateSession).not.toHaveBeenCalled();
  });

  it("a session the customer deleted is not recreated", async () => {
    const t = setup({ sessions: [] });
    await t.run();
    expect(t.setPaymentSessions).not.toHaveBeenCalled();
    expect(t.updateSession).not.toHaveBeenCalled();
  });

  it("answers with the cart read again: the surcharge and the amount the session holds", async () => {
    const t = setup({ sessions: [selected()] });
    const { body } = await t.run();
    expect(body.cart.total).toBe(2300);
    expect(body.cart.shipping_methods[0].price).toBe(800);
    expect(body.cart.payment_sessions[0].amount).toBe(2300);
    expect(t.state.remoteAmount).toBe(2300);
  });

  it("a body stored by Medusa before the settle (a replayed idempotency key) is replaced by the persisted cart even when this request changes nothing", async () => {
    // Everything is already saved and agreed (2300 in the cart, the session and the provider);
    // the body Medusa hands over is the old one (2000, shipping 500).
    const t = setup({ extra: 0, sessions: [selected({ amount: 2300 })], sessionAmount: 2300 });
    t.state.methodPrice = 800;
    t.state.remoteAmount = 2300;
    const { body, status } = await t.run();
    expect(t.updateSession).not.toHaveBeenCalled();
    expect(status).toBe(200);
    expect(body.cart.total).toBe(2300);
    expect(body.cart.shipping_methods[0].price).toBe(800);
    expect(body.cart.payment_sessions[0].amount).toBe(2300);
  });

  it("the provider refuses the new amount: the surcharge STAYS (the cart says what is owed) and the answer is a recoverable 422, not a success", async () => {
    const t = setup({
      sessions: [selected()],
      updateSession: () => async () => {
        throw new Error("rejected");
      },
    });
    const { body, status } = await t.run();
    expect(t.events).not.toContain("revert");
    expect(t.state.methodPrice).toBe(800);
    expect(status).toBe(422);
    expect(body).toMatchObject({ type: "payment_authorization_error", code: "payment_session_out_of_date" });
    expect(body.cart).toBeUndefined();
  });

  it("update accepted but the read afterwards is down: unknown, the same 422, prices kept", async () => {
    const t = setup({
      sessions: [selected()],
      updateSession: (st) => async (session, cart) => {
        st.remoteAmount = cart.total;
        st.sessionAmount = cart.total;
        st.readable = false;
        return { ...session, amount: cart.total };
      },
    });
    const { body, status } = await t.run();
    expect(status).toBe(422);
    expect(body.code).toBe("payment_session_out_of_date");
    expect(t.state.methodPrice).toBe(800);
  });

  it("the next mutation repairs a session the provider never confirmed (local amount equal, provider behind)", async () => {
    // The provider took 2300 but the answer was lost: the local session says 2300,
    // the cart says 2300, the provider can be read again and says 2000.
    const t = setup({ extra: 0, sessions: [selected({ amount: 2300 })], sessionAmount: 2300 });
    t.state.methodPrice = 800;
    t.state.remoteAmount = 2000;
    const { body, status } = await t.run();
    expect(t.updateSession).toHaveBeenCalledTimes(1);
    expect(status).toBe(200);
    expect(t.state.remoteAmount).toBe(2300);
    expect(body.cart.payment_sessions[0].amount).toBe(2300);
  });

  it.each([
    ["/store/carts/c1/taxes", true, 0],
    ["/store/carts/c1/payment-sessions", true, 1],
    ["/store/carts/c1/line-items", false, 1],
    ["/store/carts/c1/payment-sessions/stripe/refresh", false, 0],
  ])("the answer of %s is read with the native options (force_taxes=%s, so a region with automatic taxes off keeps its total)", async (url, forced) => {
    const t = setup({ method: "POST", url, sessions: [selected()] });
    const { body } = await t.run();
    expect(body.cart).toBeDefined();
    // the answer is the last read made with the route's own options, not the sync's internal reads
    const answerRead = t.retrieveWithTotals.mock.calls
      .filter((call) => call[1] && ((call[1] as { select?: unknown; relations?: string[] }).select || url.endsWith("refresh") || url.endsWith("taxes")))
      .pop()!;
    expect(answerRead).toBeDefined();
    expect(answerRead[2]).toEqual(forced ? { force_taxes: true } : undefined);
  });

  it("the answer of /taxes carries no relations the native route does not load", async () => {
    const t = setup({ method: "POST", url: "/store/carts/c1/taxes", sessions: [selected()] });
    await t.run();
    expect(t.retrieveWithTotals.mock.calls.pop()![1]).toEqual({});
  });

  it("a settle that fails after the native mutation is a recoverable 422 asking to reload, never the native success", async () => {
    const t = setup({ sessions: [] });
    const failing = new Error("db down");
    const resolvers: Record<string, unknown> = { manager: { transaction: async () => { throw failing; } } };
    const req: any = {
      method: "POST",
      originalUrl: "/store/carts/c1/line-items",
      params: {},
      scope: { resolve: (n: string) => resolvers[n] ?? {} },
    };
    let answer: (body: unknown) => void = () => undefined;
    const answered = new Promise<any>((resolve) => (answer = resolve));
    const res: any = { statusCode: 200, json: jest.fn((b: unknown) => answer(b)), status(c: number) { this.statusCode = c; return this; } };
    const next = jest.fn();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    await adjustCartShippingExtraOnPost(req, res, next);
    res.json({ cart: { id: "c1", type: "default", items: [{ id: "i1" }] } });
    const body = await answered;
    (console.error as jest.Mock).mockRestore();
    expect(res.statusCode).toBe(422);
    expect(body).toMatchObject({ code: "cart_not_settled" });
    expect(body.cart).toBeUndefined();
    void t;
  });

  it("keeps the surcharge when the provider has it and only the local save failed", async () => {
    const t = setup({
      sessions: [selected()],
      updateSession: (st) => async (_session, cart) => {
        st.remoteAmount = cart.total;
        throw new Error("sql failed after the remote update");
      },
    });
    const { body } = await t.run();
    expect(t.events).not.toContain("revert");
    expect(body.cart.shipping_methods[0].price).toBe(800);
  });

  it("detects a session that lags behind the saved prices even when nothing changes now (earlier crash)", async () => {
    // The surcharge is already saved (800 => total 2300) but the session still holds 2000.
    const t = setup({ extra: 0, sessions: [selected()], sessionAmount: 2000 });
    t.state.methodPrice = 800;
    const { body } = await t.run();
    expect(t.updateSession).toHaveBeenCalledTimes(1);
    expect(body.cart.payment_sessions[0].amount).toBe(2300);
  });

  it("makes no provider call when the session already holds the total", async () => {
    const t = setup({ extra: 0, sessions: [selected()] });
    await t.run();
    expect(t.updateSession).not.toHaveBeenCalled();
  });

  it("leaves a closed cart untouched (its shipping methods belong to the order)", async () => {
    const t = setup({ closed: true, sessions: [selected()] });
    const { body } = await t.run();
    expect(t.events).not.toContain("save");
    expect(t.updateSession).not.toHaveBeenCalled();
    expect(body.cart.shipping_methods[0].price).toBe(500);
  });

  it("never rewrites the cart of a draft order", async () => {
    const t = setup({ type: "draft_order", sessions: [selected()] });
    await t.run();
    expect(t.events).not.toContain("save");
    expect(t.updateSession).not.toHaveBeenCalled();
  });

  it("serializes with the cart lock before writing", async () => {
    const t = setup({ sessions: [selected()] });
    await t.run();
    expect(t.queries[0].sql).toContain("pg_advisory_xact_lock");
  });

  describe("routes that create, select or refresh a payment session", () => {
    it.each([
      ["POST", "/store/carts/c1/payment-sessions"],
      ["POST", "/store/carts/c1/payment-session"],
      ["POST", "/store/carts/c1/payment-sessions/stripe"],
      ["POST", "/store/carts/c1/payment-session-context"],
      ["POST", "/store/carts/c1/payment-sessions/stripe/refresh"],
    ])("%s %s settles the prices BEFORE the native handler", async (method, url) => {
      const t = setup({ method, url, sessions: [] });
      await t.run();
      expect(t.events.slice(0, 2)).toEqual(["save", "next"]);
    });

    it("other routes let the native handler run first", async () => {
      const t = setup({ sessions: [] });
      await t.run();
      expect(t.events[0]).toBe("next");
    });

    it("DELETE of a payment session does not settle before the handler", async () => {
      const t = setup({ method: "DELETE", url: "/store/carts/c1/payment-sessions/stripe", sessions: [] });
      await t.run();
      expect(t.events[0]).toBe("next");
    });

    it("a failed settle stops the request (no session starts on prices that are not final)", async () => {
      const t = setup({ url: "/store/carts/c1/payment-sessions", sessions: [] });
      const failing = new Error("db down");
      (t.queries as any).length = 0;
      const resolvers = { manager: { transaction: async () => { throw failing; } } };
      const req: any = {
        method: "POST",
        originalUrl: "/store/carts/c1/payment-sessions",
        params: {},
        scope: { resolve: (n: string) => (resolvers as any)[n] ?? { getTerritoryType: () => "standard" } },
      };
      const next = jest.fn();
      await adjustCartShippingExtraOnPost(req, { json: jest.fn() } as any, next);
      expect(next.mock.calls[0][0]).toMatchObject({ code: "cart_not_settled" });
      void failing;
    });
  });
});
