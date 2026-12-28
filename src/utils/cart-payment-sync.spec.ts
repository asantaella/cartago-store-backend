import {
  assertPaymentMatchesCart,
  CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED,
  reconcilePaymentBeforeClosing,
  sessionLagsBehind,
  stripShippingSurcharge,
  syncSelectedPaymentSession,
  withOpenCartLock,
} from "./cart-payment-sync";

type Remote = { id?: string; amount: number; currency?: string; status: string };

/** Fake container with a provider whose own state is `remote`. */
function setup(opts: {
  providerId?: "stripe" | "paypal" | "manual";
  /** Cart totals, one per read (the last one repeats). */
  totals?: number[];
  remote?: Remote | null;
  /** The provider can be read before the update, not after it. */
  remoteAfterUpdate?: Remote | null;
  updateSession?: jest.Mock;
  sessionAmount?: number | null;
}) {
  const providerId = opts.providerId ?? "stripe";
  let remote = opts.remote === undefined ? null : opts.remote;
  const totals = opts.totals ?? [2300];
  let reads = 0;
  const retrievePayment = jest.fn(async () => {
    if (!remote) throw new Error("unreachable");
    if (providerId === "paypal") {
      return {
        id: remote.id ?? "pay_1",
        status: remote.status,
        purchase_units: [
          { amount: { value: (remote.amount / 100).toFixed(2), currency_code: (remote.currency ?? "eur").toUpperCase() } },
        ],
      };
    }
    return { id: remote.id ?? "pi_1", amount: remote.amount, currency: remote.currency ?? "eur", status: remote.status };
  });
  const base = opts.updateSession ?? jest.fn(async (s: any) => s);
  const updateSession = jest.fn(async (...args: unknown[]) => {
    try {
      return await base(...args);
    } finally {
      if (opts.remoteAfterUpdate !== undefined) remote = opts.remoteAfterUpdate;
    }
  });
  const session = {
    id: "ps",
    provider_id: providerId,
    amount: opts.sessionAmount === undefined ? 2000 : opts.sessionAmount,
    is_selected: true,
    is_initiated: true,
    data: { id: providerId === "paypal" ? "pay_1" : "pi_1" },
  };
  const scope = {
    resolve: (name: string) => {
      if (name === "cartService") {
        return {
          retrieveWithTotals: async () => ({
            id: "c1",
            total: totals[Math.min(reads++, totals.length - 1)],
            region: { currency_code: "eur" },
            payment_sessions: [session],
          }),
        };
      }
      if (name === "paymentProviderService") {
        return { updateSession, retrieveProvider: () => ({ retrievePayment }) };
      }
      return {};
    },
  };
  return { scope, updateSession, retrievePayment, session };
}

describe("reconcilePaymentBeforeClosing", () => {
  it("the decision point is a single constant", () => {
    expect(typeof CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED).toBe("boolean");
  });

  it("the provider refuses the new amount: a recoverable conflict, nothing is undone", async () => {
    const s = setup({
      remote: { amount: 2000, status: "requires_payment_method" },
      updateSession: jest.fn().mockRejectedValue(new Error("provider down")),
    });
    await expect(reconcilePaymentBeforeClosing(s.scope, "c1")).rejects.toMatchObject({
      code: "payment_amount_mismatch",
    });
  });

  it("the provider cannot be read at all: unknown is not success, and nothing is undone", async () => {
    const s = setup({ remote: null });
    await expect(reconcilePaymentBeforeClosing(s.scope, "c1")).rejects.toMatchObject({
      code: "payment_amount_mismatch",
    });
  });

  it("money already confirmed (any amount): the provider is not touched, the closing gate decides", async () => {
    for (const [providerId, status] of [["paypal", "COMPLETED"], ["stripe", "requires_capture"]] as const) {
      for (const amount of [2000, 1234, 2300]) {
        const s = setup({ providerId, remote: { amount, status } });
        await expect(reconcilePaymentBeforeClosing(s.scope, "c1")).resolves.toBe("unchanged");
        expect(s.updateSession).not.toHaveBeenCalled();
      }
    }
  });

  it("the provider accepts the new amount: synced", async () => {
    const s = setup({
      remote: { amount: 2000, status: "requires_payment_method" },
      remoteAfterUpdate: { amount: 2300, status: "requires_payment_method" },
    });
    await expect(reconcilePaymentBeforeClosing(s.scope, "c1")).resolves.toBe("synced");
    expect(s.updateSession).toHaveBeenCalledTimes(1);
  });

  it("remote success followed by a local failure counts as accepted (the provider holds the total)", async () => {
    const s = setup({
      remote: { amount: 2300, status: "requires_payment_method" },
      updateSession: jest.fn().mockRejectedValue(new Error("SQL failed after the remote update")),
    });
    // Aligned already: not even asked to update.
    await expect(reconcilePaymentBeforeClosing(s.scope, "c1")).resolves.toBe("unchanged");
    expect(s.updateSession).not.toHaveBeenCalled();
  });

  it("a provider that answers another currency is a rejection", async () => {
    const s = setup({ remote: { amount: 2300, currency: "usd", status: "requires_payment_method" } });
    await expect(reconcilePaymentBeforeClosing(s.scope, "c1")).rejects.toMatchObject({
      code: "payment_amount_mismatch",
    });
  });

  it("a retry of /complete heals a session left apart by an earlier attempt", async () => {
    const s = setup({ remote: { amount: 1000, status: "requires_payment_method" } });
    await reconcilePaymentBeforeClosing(s.scope, "c1").catch(() => undefined);
    expect(s.updateSession).toHaveBeenCalledTimes(1);
  });

  it("providers that cannot be verified (manual) follow the persisted prices", async () => {
    const s = setup({ providerId: "manual", remote: null });
    await expect(reconcilePaymentBeforeClosing(s.scope, "c1")).resolves.toBe("synced");
  });
});

describe("syncSelectedPaymentSession: accepted, refused or unknown, and no undo in any case", () => {
  it("accepted: the provider holds the cart total after the update", async () => {
    const s = setup({
      remote: { amount: 2000, status: "requires_payment_method" },
      remoteAfterUpdate: { amount: 2300, status: "requires_payment_method" },
    });
    await expect(syncSelectedPaymentSession(s.scope, "c1")).resolves.toMatchObject({ outcome: "accepted", target: 2300 });
  });

  it("refused: the provider answers and still holds the old amount", async () => {
    const s = setup({
      remote: { amount: 2000, status: "requires_payment_method" },
      updateSession: jest.fn().mockRejectedValue(new Error("no")),
    });
    await expect(syncSelectedPaymentSession(s.scope, "c1")).resolves.toMatchObject({ outcome: "rejected" });
  });

  it("update accepted but the read afterwards is down: UNKNOWN, not 'refused' (the prices must stay)", async () => {
    const s = setup({
      remote: { amount: 2000, status: "requires_payment_method" },
      remoteAfterUpdate: null,
    });
    await expect(syncSelectedPaymentSession(s.scope, "c1")).resolves.toMatchObject({ outcome: "unknown" });
  });

  it("the cart total changed while the provider was being called: synced again, and then accepted", async () => {
    const s = setup({
      totals: [2300, 2600, 2600],
      remote: { amount: 2000, status: "requires_payment_method" },
    });
    // The fake provider follows the total it was last asked for.
    let held = 2000;
    s.retrievePayment.mockImplementation(async () => ({ id: "pi_1", amount: held, currency: "eur", status: "requires_payment_method" }));
    s.updateSession.mockImplementation(async (session: any, cart: any) => {
      held = cart.total;
      return session;
    });
    const result = await syncSelectedPaymentSession(s.scope, "c1");
    expect(result).toMatchObject({ outcome: "accepted", target: 2600 });
    expect(s.updateSession).toHaveBeenCalledTimes(2);
  });

  it("a total that never settles ends UNKNOWN after a few attempts", async () => {
    let n = 0;
    const s = setup({ totals: [2300], remote: { amount: 2300, status: "requires_payment_method" } });
    const resolve = s.scope.resolve;
    s.scope.resolve = (name: string) =>
      name === "cartService"
        ? {
            retrieveWithTotals: async () => ({
              id: "c1",
              total: 2000 + 100 * n++,
              region: { currency_code: "eur" },
              payment_sessions: [s.session],
            }),
          }
        : resolve(name);
    s.retrievePayment.mockImplementation(async () => ({ id: "pi_1", amount: 1, currency: "eur", status: "requires_payment_method" }));
    const result = await syncSelectedPaymentSession(s.scope, "c1");
    expect(result.outcome).toBe("unknown");
    expect(s.updateSession.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("no selected session: nothing to do", async () => {
    const s = setup({ remote: null });
    s.session.is_selected = false;
    await expect(syncSelectedPaymentSession(s.scope, "c1")).resolves.toMatchObject({ outcome: "none" });
  });
});

describe("sessionLagsBehind", () => {
  const cart: any = { id: "c1", total: 2300, region: { currency_code: "eur" } };
  it("the local amount differs: behind", async () => {
    const s = setup({ remote: null });
    await expect(sessionLagsBehind(s.scope, cart, { ...s.session, amount: 2000 } as any)).resolves.toBe(true);
  });
  it("the local amount agrees but the provider holds another one (an unconfirmed update): behind", async () => {
    const s = setup({ remote: { amount: 2000, status: "requires_payment_method" } });
    await expect(sessionLagsBehind(s.scope, cart, { ...s.session, amount: 2300 } as any)).resolves.toBe(true);
  });
  it("the provider holds the total: not behind", async () => {
    const s = setup({ remote: { amount: 2300, status: "requires_payment_method" } });
    await expect(sessionLagsBehind(s.scope, cart, { ...s.session, amount: 2300 } as any)).resolves.toBe(false);
  });
  it("money already confirmed or provider unreadable: not a reason to fail an unrelated change", async () => {
    const locked = setup({ remote: { amount: 2000, status: "requires_capture" } });
    await expect(sessionLagsBehind(locked.scope, cart, { ...locked.session, amount: 2300 } as any)).resolves.toBe(false);
    const down = setup({ remote: null });
    await expect(sessionLagsBehind(down.scope, cart, { ...down.session, amount: 2300 } as any)).resolves.toBe(false);
  });
});

describe("sessionLagsBehind: a provider that does not answer", () => {
  it("waits 4 s at most and does not count as behind", async () => {
    jest.useFakeTimers();
    try {
      const scope: any = { resolve: () => ({ retrieveProvider: () => ({ retrievePayment: () => new Promise(() => undefined) }) }) };
      const cart: any = { id: "c1", total: 2300, region: { currency_code: "eur" } };
      const session: any = { id: "ps", provider_id: "stripe", is_selected: true, amount: 2300, data: { id: "pi_1" } };
      let result: boolean | undefined;
      const done = sessionLagsBehind(scope, cart, session).then((r) => { result = r; });
      await jest.advanceTimersByTimeAsync(3900);
      expect(result).toBeUndefined();
      await jest.advanceTimersByTimeAsync(200);
      await done;
      expect(result).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("assertPaymentMatchesCart (last gate before an order exists)", () => {
  const scopeFor = (remote: Remote | null, providerId = "stripe", delay?: number) => ({
    resolve: () => ({
      retrieveProvider: () => ({
        retrievePayment: async () => {
          if (delay) await new Promise((r) => setTimeout(r, delay));
          if (!remote) throw new Error("down");
          if (providerId === "paypal") {
            return {
              id: remote.id ?? "pay_1",
              status: remote.status,
              purchase_units: [{ amount: { value: (remote.amount / 100).toFixed(2), currency_code: "EUR" } }],
            };
          }
          return { id: remote.id ?? "pi_1", amount: remote.amount, currency: "eur", status: remote.status };
        },
      }),
    }),
  });
  const cart = (total: number, paymentAmount: number, providerId = "stripe"): any => ({
    id: "c1",
    total,
    region: { currency_code: "eur" },
    payment: {
      id: "pay",
      amount: paymentAmount,
      provider_id: providerId,
      currency_code: "eur",
      data: { id: providerId === "paypal" ? "pay_1" : "pi_1" },
    },
  });
  const repairTo = (stripped: any) => {
    const setPaymentAmount = jest.fn(async () => undefined);
    const withoutSurcharge = jest.fn(async () => stripped);
    return { repair: { withoutSurcharge, setPaymentAmount }, setPaymentAmount, withoutSurcharge };
  };

  let errorLog: jest.SpyInstance;
  let infoLog: jest.SpyInstance;
  beforeEach(() => {
    errorLog = jest.spyOn(console, "error").mockImplementation(() => undefined);
    infoLog = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    errorLog.mockRestore();
    infoLog.mockRestore();
    delete process.env.PAYMENT_PROVIDER_READ_TIMEOUT_MS;
  });

  it("passes when payment, provider and cart agree", async () => {
    await expect(
      assertPaymentMatchesCart(scopeFor({ amount: 2300, status: "requires_capture" }), cart(2300, 2300)),
    ).resolves.toBe("ok");
  });

  it("blocks (recoverable) when the provider can still be paid again and holds another amount", async () => {
    await expect(
      assertPaymentMatchesCart(scopeFor({ amount: 2000, status: "requires_payment_method" }), cart(2300, 2000)),
    ).rejects.toMatchObject({ code: "payment_amount_mismatch" });
    await expect(
      assertPaymentMatchesCart(scopeFor({ amount: 2000, status: "requires_payment_method" }), cart(2300, 2300)),
    ).rejects.toMatchObject({ code: "payment_amount_mismatch" });
  });

  it("money already held for another amount, no repair possible: its own code, a log line and no 'confirm again' text", async () => {
    let error: any;
    await assertPaymentMatchesCart(scopeFor({ amount: 2000, status: "requires_capture" }), cart(2300, 2300)).catch(
      (e) => (error = e),
    );
    expect(error.code).toBe("payment_confirmed_amount_mismatch");
    expect(error.message).toMatch(/do not pay again/i);
    expect(error.message).not.toMatch(/confirm the payment again/i);
    const line = String(errorLog.mock.calls[0][0]);
    expect(line).toContain("[payment-reconciliation] confirmed_amount_mismatch");
    expect(line).toContain('"cart_id":"c1"');
    expect(line).toContain('"attempt":"pi_1"');
    expect(line).toContain('"provider_amount":2000');
    expect(line).toContain('"cart_total":2300');
  });

  it("money held for the cart total without the surcharge: closes at it, Payment amount aligned (Stripe)", async () => {
    const r = repairTo({ ...cart(2000, 2300), total: 2000 });
    const out = await assertPaymentMatchesCart(
      scopeFor({ amount: 2000, status: "requires_capture" }),
      cart(2300, 2300),
      r.repair,
    );
    if (CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED) {
      expect(out).toBe("kept_previous");
      expect(r.setPaymentAmount).toHaveBeenCalledWith("pay", 2000);
    } else {
      expect(r.withoutSurcharge).not.toHaveBeenCalled();
    }
  });

  it("same with PayPal COMPLETED", async () => {
    const r = repairTo({ ...cart(2000, 2300, "paypal"), total: 2000 });
    const run = assertPaymentMatchesCart(
      scopeFor({ amount: 2000, status: "COMPLETED" }, "paypal"),
      cart(2300, 2300, "paypal"),
      r.repair,
    );
    if (CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED) {
      await expect(run).resolves.toBe("kept_previous");
      expect(r.setPaymentAmount).toHaveBeenCalledWith("pay", 2000);
    } else {
      await expect(run).rejects.toMatchObject({ code: "payment_confirmed_amount_mismatch" });
    }
  });

  it("money held for any other amount: no order even with a repair, and nothing is written", async () => {
    const r = repairTo({ ...cart(2000, 2300), total: 2000 });
    await expect(
      assertPaymentMatchesCart(scopeFor({ amount: 1234, status: "requires_capture" }), cart(2300, 2300), r.repair),
    ).rejects.toMatchObject({ code: "payment_confirmed_amount_mismatch" });
    expect(r.setPaymentAmount).not.toHaveBeenCalled();
  });

  it("no surcharge to take out: the confirmed mismatch stands", async () => {
    const r = repairTo(null);
    await expect(
      assertPaymentMatchesCart(scopeFor({ amount: 2000, status: "requires_capture" }), cart(2300, 2300), r.repair),
    ).rejects.toMatchObject({ code: "payment_confirmed_amount_mismatch" });
    expect(r.setPaymentAmount).not.toHaveBeenCalled();
  });

  it("another currency or another attempt never closes at the stripped total", async () => {
    const r = repairTo({ ...cart(2000, 2300), total: 2000 });
    await expect(
      assertPaymentMatchesCart(
        scopeFor({ id: "pi_other", amount: 2000, status: "requires_capture" }),
        cart(2300, 2300),
        r.repair,
      ),
    ).rejects.toMatchObject({ code: "payment_confirmed_amount_mismatch" });
    expect(r.setPaymentAmount).not.toHaveBeenCalled();
  });

  it("blocks when the provider cannot be asked, and logs it", async () => {
    await expect(assertPaymentMatchesCart(scopeFor(null), cart(2300, 2300))).rejects.toMatchObject({
      code: "payment_amount_mismatch",
    });
    expect(String(errorLog.mock.calls[0][0])).toContain("provider_unreachable");
  });

  it("a provider that does not answer in time is bounded by PAYMENT_PROVIDER_READ_TIMEOUT_MS: recoverable error, no hang", async () => {
    process.env.PAYMENT_PROVIDER_READ_TIMEOUT_MS = "30";
    const started = Date.now();
    await expect(
      assertPaymentMatchesCart(scopeFor({ amount: 2300, status: "requires_capture" }, "stripe", 5000), cart(2300, 2300)),
    ).rejects.toMatchObject({ code: "payment_amount_mismatch" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("blocks when the intent of the event is not the intent of the payment", async () => {
    await expect(
      assertPaymentMatchesCart(scopeFor({ id: "pi_other", amount: 2300, status: "requires_capture" }), cart(2300, 2300)),
    ).rejects.toMatchObject({ code: "payment_confirmed_amount_mismatch" });
  });

  it("does not look at draft orders", async () => {
    await expect(
      assertPaymentMatchesCart(scopeFor(null), { ...cart(2300, 1), type: "draft_order" }),
    ).resolves.toBe("ok");
  });
});

describe("stripShippingSurcharge", () => {
  it("only touches the unplaced shipping methods of the cart that carry a surcharge", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const runner = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return [{ id: "sm" }];
      },
    };
    await expect(stripShippingSurcharge(runner, "c1")).resolves.toBe(1);
    expect(calls[0].sql).toContain("order_id IS NULL");
    expect(calls[0].sql).toContain("cart_id = $1");
    expect(calls[0].sql).toContain("shipping_extra_total");
    expect(calls[0].params?.[0]).toBe("c1");
  });
});

describe("cart lock", () => {
  it("runs the work in a transaction that took the advisory lock first and gets null when closed", async () => {
    const order: string[] = [];
    const manager: any = {
      transaction: async (fn: any) =>
        fn({
          query: async (sql: string) => {
            order.push(sql.includes("advisory") ? "lock" : "closed?");
            return sql.includes("AS closed") ? [{ closed: true }] : [];
          },
        }),
    };
    const seen = await withOpenCartLock(manager, "c1", async (tm) => tm);
    expect(order).toEqual(["lock", "closed?"]);
    expect(seen).toBeNull();
  });
});

/**
 * The business decision point has two values; both are exercised here by
 * flipping the single constant (compiled to a plain `exports.` property).
 */
describe.each([true, false])(
  "CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED = %s",
  (value) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sync = require("./cart-payment-sync");
    const original = sync.CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED;
    let spy: jest.SpyInstance;
    beforeEach(() => {
      sync.CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED = value;
      spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
      jest.spyOn(console, "log").mockImplementation(() => undefined);
    });
    afterEach(() => {
      sync.CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED = original;
      jest.restoreAllMocks();
    });

    it("paid for the previous total, /complete would raise it: the closing gate decides, never the reconcile", async () => {
      const s = setup({ remote: { amount: 2000, status: "requires_capture" } });
      await expect(reconcilePaymentBeforeClosing(s.scope, "c1")).resolves.toBe("unchanged");
      expect(s.updateSession).not.toHaveBeenCalled();
    });

    it("the last gate with money held for the total without the surcharge", async () => {
      const remote = { id: "pi_1", amount: 2000, currency: "eur", status: "requires_capture" };
      const scope: any = { resolve: () => ({ retrieveProvider: () => ({ retrievePayment: async () => remote }) }) };
      const cart: any = { id: "c1", total: 2300, region: { currency_code: "eur" }, payment: { id: "pay", amount: 2300, provider_id: "stripe", currency_code: "eur", data: { id: "pi_1" } } };
      const setPaymentAmount = jest.fn(async () => undefined);
      const repair = { withoutSurcharge: jest.fn(async () => ({ ...cart, total: 2000 })), setPaymentAmount };
      const run = assertPaymentMatchesCart(scope, cart, repair);
      if (value) {
        await expect(run).resolves.toBe("kept_previous");
        expect(setPaymentAmount).toHaveBeenCalledWith("pay", 2000);
      } else {
        await expect(run).rejects.toMatchObject({ code: "payment_confirmed_amount_mismatch" });
        expect(repair.withoutSurcharge).not.toHaveBeenCalled();
        expect(setPaymentAmount).not.toHaveBeenCalled();
      }
    });
  },
);
