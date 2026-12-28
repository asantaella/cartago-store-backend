import { assertPaymentMatchesCart, syncSelectedPaymentSession } from "./cart-payment-sync";

const stripeScope = (remote: any, extra: Record<string, unknown> = {}) => ({
  resolve: () => ({
    retrieveProvider: () => ({
      retrievePayment: async () => {
        if (!remote) throw new Error("down");
        return { id: "pi_1", currency: "eur", ...remote };
      },
    }),
    ...extra,
  }),
});

const cartWith = (over: Record<string, unknown>): any => ({
  id: "c1",
  total: 2300,
  region: { currency_code: "eur" },
  payment: {
    id: "pay",
    amount: 2300,
    provider_id: "stripe",
    currency_code: "eur",
    data: { id: "pi_1" },
  },
  ...over,
});

describe("assertPaymentMatchesCart: closed gate", () => {
  let log: jest.SpyInstance;
  let err: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    err = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    log.mockRestore();
    err.mockRestore();
  });

  it("a zero total with a positive Payment does not pass", async () => {
    await expect(
      assertPaymentMatchesCart(stripeScope({ amount: 2300, status: "requires_capture" }), cartWith({ total: 0 })),
    ).rejects.toMatchObject({ code: "payment_confirmed_amount_mismatch" });
  });

  it("a legitimate zero total (no payment, or a zero Payment) passes", async () => {
    await expect(assertPaymentMatchesCart(stripeScope(null), cartWith({ total: 0, payment: null }))).resolves.toBe("ok");
    await expect(
      assertPaymentMatchesCart(stripeScope(null), cartWith({ total: 0, payment: { ...cartWith({}).payment, amount: 0 } })),
    ).resolves.toBe("ok");
  });

  it("a verifiable gateway without attempt id is not accepted just because the amounts match", async () => {
    const cart = cartWith({ payment: { ...cartWith({}).payment, data: {} } });
    await expect(
      assertPaymentMatchesCart(stripeScope({ amount: 2300, status: "requires_capture" }), cart),
    ).rejects.toMatchObject({ code: "payment_amount_mismatch" });
  });

  it("the Payment currency is contrasted with the region", async () => {
    const cart = cartWith({ payment: { ...cartWith({}).payment, currency_code: "usd" } });
    await expect(
      assertPaymentMatchesCart(stripeScope({ amount: 2300, status: "requires_capture" }), cart),
    ).rejects.toMatchObject({ code: "payment_amount_mismatch" });
  });
});

describe("syncSelectedPaymentSession", () => {
  const session = (provider_id: string) => ({
    id: "ps",
    provider_id,
    amount: 2000,
    is_selected: true,
    is_initiated: true,
    data: { id: "pi_1" },
  });
  const scopeOf = (provider: string, remote: any, updateSession: jest.Mock) => ({
    resolve: (name: string) =>
      name === "cartService"
        ? {
            retrieveWithTotals: async () => ({
              id: "c1",
              total: 2300,
              region: { currency_code: "eur" },
              payment_sessions: [session(provider)],
            }),
          }
        : {
            updateSession,
            retrieveProvider: () => ({
              retrievePayment: async () => {
                if (!remote) throw new Error("down");
                return { id: "pi_1", currency: "eur", ...remote };
              },
            }),
          },
  });

  it("the provider took the update and says the new amount: accepted", async () => {
    const r = await syncSelectedPaymentSession(
      scopeOf("stripe", { amount: 2300, status: "requires_payment_method" }, jest.fn(async (s) => s)) as any,
      "c1",
    );
    expect(r.outcome).toBe("accepted");
  });

  it("the update went through but the provider cannot be read afterwards: not accepted (unknown, never a success)", async () => {
    const r = await syncSelectedPaymentSession(
      scopeOf("stripe", null, jest.fn(async (s) => s)) as any,
      "c1",
    );
    expect(r.outcome).toBe("unknown");
  });

  it("the provider still holds the old amount after an update without error: not accepted", async () => {
    const r = await syncSelectedPaymentSession(
      scopeOf("stripe", { amount: 2000, status: "requires_payment_method" }, jest.fn(async (s) => s)) as any,
      "c1",
    );
    expect(r.outcome).toBe("rejected");
  });

  it("a gateway that cannot be verified (manual) follows the persisted total", async () => {
    const r = await syncSelectedPaymentSession(
      scopeOf("manual", null, jest.fn(async (s) => s)) as any,
      "c1",
    );
    expect(r.outcome).toBe("accepted");
  });
});
