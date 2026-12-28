import { blockEconomicChangeAfterPayment } from "./cart-confirmed-payment-guard";

type Opts = {
  remote?: { amount: number; status: string } | null;
  session?: boolean;
  cart?: Record<string, unknown>;
};

const run = async (method: string, url: string, body: Record<string, unknown> = {}, o: Opts = {}) => {
  const retrievePayment = jest.fn(async () => {
    if (o.remote === null) throw new Error("provider down");
    const remote = o.remote ?? { amount: 2000, status: "requires_capture" };
    return { id: "pi_1", amount: remote.amount, currency: "eur", status: remote.status };
  });
  const retrieve = jest.fn(async () => ({
    id: "c1",
    region_id: "reg_1",
    payment_sessions:
      o.session === false
        ? []
        : [{ id: "ps", provider_id: "stripe", is_selected: true, is_initiated: true, amount: 2000, data: { id: "pi_1" } }],
    shipping_address: { country_code: "es", postal_code: "28001", first_name: "A" },
    discounts: [{ code: "WELCOME" }],
    gift_cards: [{ code: "GC-1" }],
    ...o.cart,
  }));
  const services: Record<string, unknown> = {
    cartService: { retrieve },
    paymentProviderService: { retrieveProvider: () => ({ retrievePayment }) },
  };
  const req: any = { method, originalUrl: url, body, scope: { resolve: (n: string) => services[n] } };
  const next = jest.fn();
  await blockEconomicChangeAfterPayment(req, {} as any, next);
  return { next, retrieve, retrievePayment, blocked: next.mock.calls[0]?.[0] };
};

describe("blockEconomicChangeAfterPayment (money already confirmed at the provider)", () => {
  let spy: jest.SpyInstance;
  beforeEach(() => {
    spy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ["POST", "/store/carts/c1/line-items"],
    ["POST", "/store/carts/c1/line-items/li_1"],
    ["DELETE", "/store/carts/c1/line-items/li_1"],
    ["POST", "/store/carts/c1/shipping-methods"],
    ["DELETE", "/store/carts/c1/discounts/WELCOME"],
  ])("%s %s is refused before the native handler, with its own code", async (method, url) => {
    const { blocked, next } = await run(method, url);
    expect(next).toHaveBeenCalledTimes(1);
    expect(blocked).toMatchObject({ type: "payment_authorization_error", code: "payment_confirmed_cart_locked" });
  });

  it.each([
    ["region", { region_id: "reg_2" }],
    ["discounts", { discounts: [{ code: "OTHER" }] }],
    ["discounts removed", { discounts: [] }],
    ["gift cards", { gift_cards: [{ code: "GC-2" }] }],
    ["country", { shipping_address: { country_code: "pt" } }],
    ["postal code (Canarias)", { shipping_address: { postal_code: "35001" } }],
    ["country_code", { country_code: "fr" }],
    ["another saved address", { shipping_address: "addr_other" }],
  ])("an update that changes the %s is refused", async (_label, body) => {
    const { blocked } = await run("POST", "/store/carts/c1", body);
    expect(blocked).toMatchObject({ code: "payment_confirmed_cart_locked" });
  });

  it.each([
    ["e-mail", { email: "a@b.c" }],
    ["same address, other name/phone", { shipping_address: { country_code: "ES", postal_code: "28001", phone: "1", first_name: "B" } }],
    ["same discounts and gift cards", { discounts: [{ code: "welcome" }], gift_cards: [{ code: "gc-1" }] }],
    ["same region", { region_id: "reg_1" }],
    ["billing address", { billing_address: { country_code: "fr", postal_code: "75001" } }],
  ])("an update without economic effect (%s) passes", async (_label, body) => {
    const { blocked, next } = await run("POST", "/store/carts/c1", body);
    expect(next).toHaveBeenCalledWith();
    expect(blocked).toBeUndefined();
  });

  it.each([
    ["POST", "/store/carts/c1/complete"],
    ["POST", "/store/carts/c1/payment-sessions"],
    ["POST", "/store/carts/c1/payment-session-context"],
    ["POST", "/store/carts/c1/payment-sessions/stripe/refresh"],
    ["DELETE", "/store/carts/c1/payment-sessions/stripe"],
    ["POST", "/store/carts/c1/taxes"],
  ])("%s %s is not an economic change: no provider call at all", async (method, url) => {
    const { next, retrievePayment, retrieve } = await run(method, url);
    expect(next).toHaveBeenCalledWith();
    expect(retrievePayment).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("without a confirmed payment (the provider can still be paid again) everything passes", async () => {
    const { next } = await run("POST", "/store/carts/c1/line-items", {}, { remote: { amount: 2000, status: "requires_payment_method" } });
    expect(next).toHaveBeenCalledWith();
  });

  it("without a selected session everything passes and the provider is not asked", async () => {
    const { next, retrievePayment } = await run("POST", "/store/carts/c1/line-items", {}, { session: false });
    expect(next).toHaveBeenCalledWith();
    expect(retrievePayment).not.toHaveBeenCalled();
  });

  it("a provider that cannot be read lets the change pass (the closing gate protects the money)", async () => {
    const { next } = await run("POST", "/store/carts/c1/line-items", {}, { remote: null });
    expect(next).toHaveBeenCalledWith();
  });

  it("a draft order cart is never blocked and the provider is not asked (drafts keep their own flow)", async () => {
    const { next, blocked, retrievePayment } = await run("POST", "/store/carts/c1", { shipping_address: { postal_code: "35001" } }, { cart: { type: "draft_order" } });
    expect(next).toHaveBeenCalledWith();
    expect(blocked).toBeUndefined();
    expect(retrievePayment).not.toHaveBeenCalled();
  });

  it("a provider that does not answer holds the request 4 s at most, then the change passes", async () => {
    jest.useFakeTimers();
    try {
      const services: Record<string, unknown> = {
        cartService: {
          retrieve: async () => ({
            id: "c1",
            region_id: "reg_1",
            payment_sessions: [{ provider_id: "stripe", is_selected: true, is_initiated: true, data: { id: "pi_1" } }],
          }),
        },
        paymentProviderService: { retrieveProvider: () => ({ retrievePayment: () => new Promise(() => undefined) }) },
      };
      const req: any = { method: "POST", originalUrl: "/store/carts/c1/line-items", body: {}, scope: { resolve: (n: string) => services[n] } };
      const next = jest.fn();
      const done = blockEconomicChangeAfterPayment(req, {} as any, next);
      await jest.advanceTimersByTimeAsync(3900);
      expect(next).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(200);
      await done;
      expect(next).toHaveBeenCalledWith();
    } finally {
      jest.useRealTimers();
    }
  });

  it("PayPal COMPLETED counts as confirmed too", async () => {
    const services: Record<string, unknown> = {
      cartService: {
        retrieve: async () => ({
          payment_sessions: [{ provider_id: "paypal", is_selected: true, is_initiated: true, data: { id: "pay_1" } }],
        }),
      },
      paymentProviderService: {
        retrieveProvider: () => ({
          retrievePayment: async () => ({ id: "pay_1", status: "COMPLETED", purchase_units: [{ amount: { value: "20.00", currency_code: "EUR" } }] }),
        }),
      },
    };
    const next = jest.fn();
    await blockEconomicChangeAfterPayment(
      { method: "POST", originalUrl: "/store/carts/c1/line-items", body: {}, scope: { resolve: (n: string) => services[n] } } as any,
      {} as any,
      next,
    );
    expect(next.mock.calls[0][0]).toMatchObject({ code: "payment_confirmed_cart_locked" });
    void spy;
  });
});
