import { discountsForShippingMethodTotals, FREE_SHIPPING_EXTRA_MARKER } from "../../utils/free-shipping-extra";
import { presentCartForTaxZone, syncCartShippingExtra } from "./cart-pricing-helpers";
import { adjustCartPricesInDb } from "./cart-pricing-db-update";
import { persistCartPricingOnComplete } from "./cart-pricing-on-complete";
import { CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED } from "../../utils/cart-payment-sync";
import { discardReservedShippingMethodData } from "./sanitize-shipping-method-data";
import OrderService from "../../services/order";

// OrderService.createFromCart settles the surcharge through the database; these
// unit tests drive its decision with fakes (the real one runs in the e2e).
const mockSettleSurcharge = jest.fn(async (..._args: unknown[]) => false);
jest.mock("./cart-pricing-db-update", () => ({
  ...jest.requireActual("./cart-pricing-db-update"),
  settleShippingSurcharge: (...args: unknown[]) => mockSettleSurcharge(...args),
}));

const free = { rule: { type: "free_shipping" } };

const method = (id: string, price: number, optionAmount: number, data: Record<string, unknown> = {}) =>
  ({ id, price, data, includes_tax: true, shipping_option: { amount: optionAmount } } as any);

const cartOf = (methods: any[], extraPerUnit = 300, discounts: any[] = []) =>
  ({
    id: "c1",
    items: [{ id: "i", quantity: 1, variant: { shipping_option_price_extra: extraPerUnit } }],
    shipping_methods: methods,
    discounts,
  } as any);

const sum = (cart: any) => cart.shipping_methods.reduce((t: number, m: any) => t + m.price, 0);

describe("the surcharge is charged once per cart, whatever the number of shipping methods", () => {
  it("two paid methods (two shipping profiles) without coupon: base prices + surcharge once", () => {
    const cart = cartOf([method("a", 1000, 1000), method("b", 700, 700)]);
    syncCartShippingExtra(cart);
    expect(sum(cart)).toBe(1000 + 700 + 300);
  });

  it("two paid methods with a free shipping coupon: only the surcharge, once", () => {
    const cart = cartOf([method("a", 0, 1000), method("b", 0, 700)], 300, [free]);
    syncCartShippingExtra(cart);
    expect(sum(cart)).toBe(300);
  });

  it("with coupon the shipping equals the one without coupon minus the base prices", () => {
    const without = cartOf([method("a", 1000, 1000), method("b", 700, 700)]);
    syncCartShippingExtra(without);
    const withCoupon = cartOf([method("a", 0, 1000), method("b", 0, 700)], 300, [free]);
    syncCartShippingExtra(withCoupon);
    expect(sum(withCoupon)).toBe(sum(without) - 1000 - 700);
  });

  it("removing the coupon restores the same prices as a cart that never had it", () => {
    const cart = cartOf([method("a", 0, 1000), method("b", 0, 700)], 300, [free]);
    syncCartShippingExtra(cart);
    cart.discounts = [];
    for (const m of cart.shipping_methods) m.price = m.shipping_option.amount; // native restore
    syncCartShippingExtra(cart);
    expect(sum(cart)).toBe(2000);
  });

  it("a zero-price method (pickup) never carries the surcharge; the paid one does, in any order", () => {
    for (const methods of [
      [method("a", 0, 0), method("b", 1000, 1000)],
      [method("a", 1000, 1000), method("b", 0, 0)],
    ]) {
      const cart = cartOf(methods);
      syncCartShippingExtra(cart);
      const pickup = cart.shipping_methods.find((m: any) => m.shipping_option.amount === 0);
      expect(pickup.price).toBe(0);
      expect(sum(cart)).toBe(1300);
    }
  });

  it("only pickup methods: nothing is charged", () => {
    const cart = cartOf([method("a", 0, 0), method("b", 0, 0)], 300, [free]);
    syncCartShippingExtra(cart);
    expect(sum(cart)).toBe(0);
  });

  it("is deterministic: the carrier is the smallest id, whatever the order received", () => {
    const one = cartOf([method("b", 700, 700), method("a", 1000, 1000)]);
    const two = cartOf([method("a", 1000, 1000), method("b", 700, 700)]);
    syncCartShippingExtra(one);
    syncCartShippingExtra(two);
    const priceOf = (cart: any, id: string) => cart.shipping_methods.find((m: any) => m.id === id).price;
    expect(priceOf(one, "a")).toBe(priceOf(two, "a"));
    expect(priceOf(one, "b")).toBe(priceOf(two, "b"));
  });

  it("running it twice changes nothing (no cents gained or lost)", () => {
    const cart = cartOf([method("a", 1000, 1000), method("b", 700, 700)]);
    syncCartShippingExtra(cart);
    expect(syncCartShippingExtra(cart)).toHaveLength(0);
    expect(sum(cart)).toBe(2000);
  });

  it("reports the method it changed and the price it had", () => {
    const cart = cartOf([method("a", 1000, 1000)]);
    const changes = syncCartShippingExtra(cart);
    expect(changes).toHaveLength(1);
    expect(changes[0].before.price).toBe(1000);
    expect(changes[0].method.price).toBe(1300);
  });
});

describe("gift cards follow the new total in a tax exempt zone", () => {
  const newTotalsService = {
    getGiftCardableAmount: ({ subtotal, shipping_total, discount_total, tax_total }: any) =>
      subtotal + shipping_total + tax_total - discount_total,
    getGiftCardTotals: async (amount: number, { giftCards }: any) => ({
      total: Math.min(amount, giftCards[0].balance),
      tax_total: 0,
    }),
  };
  const req: any = { scope: { resolve: () => newTotalsService } };
  const exempt = { isTaxExempt: true, postalCode: "35001", territoryType: "canarias", countryCode: "ES" } as any;
  const standard = { ...exempt, isTaxExempt: false, territoryType: "standard" } as any;

  const cartWith = (balance: number): any => ({
    id: "c1",
    region: { tax_rate: 21 },
    gift_cards: [{ id: "gc", balance }],
    items: [{ id: "i", quantity: 1, unit_price: 1000, metadata: {}, total: 1000, subtotal: 1000 }],
    subtotal: 1000,
    discount_total: 0,
    item_tax_total: 0,
    tax_total: 0,
    shipping_total: 300,
    gift_card_total: 0,
    gift_card_tax_total: 0,
    total: 1300,
    shipping_methods: [
      { id: "sm", price: 300, includes_tax: false, data: { shipping_extra_total: 300, [FREE_SHIPPING_EXTRA_MARKER]: true }, tax_total: 0 },
    ],
  });

  it("a partial gift card is taken from the total that includes the surcharge", async () => {
    const cart = cartWith(500);
    await presentCartForTaxZone(req, cart, exempt);
    // item 1000 => 826 without VAT, surcharge 300 untouched: 1126 - 500
    expect(cart.gift_card_total).toBe(500);
    expect(cart.total).toBe(626);
  });

  it("a gift card that covers everything leaves the total at zero", async () => {
    const cart = cartWith(5000);
    await presentCartForTaxZone(req, cart, exempt);
    expect(cart.gift_card_total).toBe(1126);
    expect(cart.total).toBe(0);
  });

  it("without gift cards the totals are not recalculated", async () => {
    const cart = cartWith(0);
    cart.gift_cards = [];
    await presentCartForTaxZone(req, cart, exempt);
    expect(cart.gift_card_total).toBe(0);
    expect(cart.total).toBe(1126);
  });

  it("outside exempt zones the response is left as Medusa built it", () => {
    const cart = cartWith(500);
    expect(presentCartForTaxZone(req, cart, standard)).toBeUndefined();
    expect(cart.total).toBe(1300);
  });

  it("a draft order keeps its native gift card totals", () => {
    const cart = cartWith(500);
    cart.type = "draft_order";
    const result = presentCartForTaxZone(req, cart, exempt);
    expect(result).toBeUndefined();
    expect(cart.gift_card_total).toBe(0);
  });
});

describe("reserved shipping method data", () => {
  it("the client cannot send the surcharge keys", () => {
    const req: any = {
      body: {
        option_id: "so",
        data: { [FREE_SHIPPING_EXTRA_MARKER]: true, shipping_extra_total: 1, note: "keep" },
      },
    };
    const next = jest.fn();
    discardReservedShippingMethodData(req, {} as any, next);
    expect(req.body.data).toEqual({ note: "keep" });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("anything that is not an object is left to the route validation", () => {
    const req: any = { body: { option_id: "so", data: "text" } };
    discardReservedShippingMethodData(req, {} as any, jest.fn());
    expect(req.body.data).toBe("text");
  });

  it("the marker has no effect on the totals of a draft order (its shipping stays native)", async () => {
    const runner = { query: jest.fn(async () => [{ "?column?": 1 }]) };
    const marked = { id: "sm", cart_id: "draft", data: { [FREE_SHIPPING_EXTRA_MARKER]: true } };
    const discounts = [free as any];
    expect(await discountsForShippingMethodTotals(runner, marked, discounts)).toBe(discounts);
  });

  it("the marker has effect on a store cart", async () => {
    const runner = { query: jest.fn(async () => []) };
    const marked = { id: "sm", cart_id: "store", data: { [FREE_SHIPPING_EXTRA_MARKER]: true } };
    expect(await discountsForShippingMethodTotals(runner, marked, [free as any])).toEqual([]);
  });
});

describe("closed carts are not written", () => {
  it("adjustCartPricesInDb does nothing on a cart that has an order (a late request)", async () => {
    const save = jest.fn();
    const findOne = jest.fn();
    const tm: any = {
      query: jest.fn(async (sql: string) => (sql.includes("AS closed") ? [{ closed: true }] : [])),
      getRepository: () => ({ findOne, save }),
    };
    const manager: any = { transaction: async (fn: any) => fn(tm) };
    const result = await adjustCartPricesInDb(manager, "c1", {
      isTaxExempt: true,
      postalCode: "35001",
      territoryType: "canarias",
    }, { resolve: jest.fn() });
    expect(result).toEqual({ closed: true });
    expect(findOne).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("/complete on a closed cart leaves it alone and lets the order creation answer", async () => {
    const save = jest.fn();
    const tm: any = {
      query: jest.fn(async (sql: string) => (sql.includes("AS closed") ? [{ closed: true }] : [])),
      getRepository: () => ({ findOne: jest.fn(), save }),
    };
    const req: any = {
      params: { id: "c1" },
      scope: {
        resolve: (name: string) =>
          name === "manager" ? { transaction: async (fn: any) => fn(tm) } : name === "spanishTaxService" ? {} : {},
      },
    };
    const next = jest.fn();
    await persistCartPricingOnComplete(req, {} as any, next);
    expect(save).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });

  it("/complete with money already confirmed for another amount: nothing is reverted or sent to the provider, the closing gate decides", async () => {
    const cart = {
      id: "c1",
      type: "default",
      items: [{ id: "i", quantity: 1, variant: { shipping_option_price_extra: 300 } }],
      shipping_methods: [method("a", 1000, 1000)],
      discounts: [],
      shipping_address: { postal_code: "28001", country_code: "es" },
      metadata: {},
    };
    const saved: any[] = [];
    const tm: any = {
      query: jest.fn(async (sql: string) => (sql.includes("AS closed") ? [{ closed: false }] : [])),
      getRepository: () => ({ findOne: async () => cart, save: async (x: any) => (saved.push(x), x) }),
    };
    const session = { id: "ps", provider_id: "paypal", amount: 1000, is_selected: true, is_initiated: true, data: { id: "pay_1" } };
    const services: Record<string, any> = {
      manager: { transaction: async (fn: any) => fn(tm) },
      spanishTaxService: { getTerritoryType: () => "peninsula", isTaxExemptAddress: () => false },
      cacheService: { invalidate: async () => undefined },
      cartService: {
        retrieveWithTotals: async () => ({ id: "c1", total: 1300, region: { currency_code: "eur" }, payment_sessions: [session] }),
      },
      paymentProviderService: {
        retrieveProvider: () => ({
          retrievePayment: async () => ({
            id: "pay_1",
            status: "COMPLETED",
            purchase_units: [{ amount: { value: "7.77", currency_code: "EUR" } }],
          }),
        }),
        updateSession: jest.fn(),
      },
    };
    const req: any = { params: { id: "c1" }, scope: { resolve: (n: string) => services[n] } };
    const next = jest.fn();
    await persistCartPricingOnComplete(req, {} as any, next);
    // The surcharge owed stays in the cart (1300 = 1000 + 300), no "undo".
    expect(cart.shipping_methods[0].price).toBe(1300);
    expect(next).toHaveBeenCalledWith();
    expect(services.paymentProviderService.updateSession).not.toHaveBeenCalled();
  });

  it("/complete whose settle fails does not continue to the closing: a recoverable 422", async () => {
    const tm: any = {
      query: jest.fn(async (sql: string) => (sql.includes("AS closed") ? [{ closed: false }] : [])),
      getRepository: () => ({
        findOne: async () => {
          throw new Error("db down");
        },
        save: jest.fn(),
      }),
    };
    const req: any = {
      params: { id: "c1" },
      scope: {
        resolve: (name: string) =>
          name === "manager" ? { transaction: async (fn: any) => fn(tm) } : name === "spanishTaxService" ? {} : {},
      },
    };
    const next = jest.fn();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    await persistCartPricingOnComplete(req, {} as any, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({ code: "cart_not_settled" });
    (console.error as jest.Mock).mockRestore();
  });

  it("/complete in an exempt zone: a base of 500 with a surcharge of 300 gives 713 (the surcharge is not divided), also without the coupon", async () => {
    const refreshAdjustments_ = jest.fn(async () => undefined);
    const cart: any = {
      id: "c1",
      type: "default",
      items: [{ id: "i", quantity: 1, unit_price: 1000, variant: { shipping_option_price_extra: 300 }, metadata: {}, adjustments: [] }],
      shipping_methods: [method("a", 500, 500)],
      discounts: [],
      shipping_address: { postal_code: "35001", country_code: "es" },
      metadata: {},
    };
    const tm: any = {
      query: jest.fn(async (sql: string) => (sql.includes("AS closed") ? [{ closed: false }] : [])),
      getRepository: () => ({ findOne: async () => cart, save: async (x: any) => x }),
    };
    const services: Record<string, any> = {
      manager: { transaction: async (fn: any) => fn(tm) },
      spanishTaxService: { getTerritoryType: () => "canarias", isTaxExemptAddress: () => true },
      cacheService: { invalidate: async () => undefined },
      cartService: {
        retrieveWithTotals: async () => ({ id: "c1", total: 0, region: {}, payment_sessions: [] }),
        withTransaction: () => ({ refreshAdjustments_ }),
      },
    };
    const req: any = { params: { id: "c1" }, scope: { resolve: (n: string) => services[n] } };
    const next = jest.fn();
    await persistCartPricingOnComplete(req, {} as any, next);
    // 500 / 1.21 = 413 (rounded) + 300 not divided
    expect(cart.shipping_methods[0].price).toBe(713);
    // the item price changed with the zone: the discounts are computed again by Medusa itself
    expect(refreshAdjustments_).toHaveBeenCalledTimes(1);
    expect(refreshAdjustments_).toHaveBeenCalledWith(cart);
    expect(next).toHaveBeenCalledWith();
  });

  it("/complete without a postal code still fixes the surcharge", async () => {
    const refreshAdjustments_ = jest.fn(async () => undefined);
    const cart: any = {
      id: "c1",
      type: "default",
      items: [{ id: "i", quantity: 1, unit_price: 1000, variant: { shipping_option_price_extra: 300 }, metadata: {} }],
      shipping_methods: [method("a", 500, 500)],
      discounts: [],
      shipping_address: { country_code: "es" },
      metadata: {},
    };
    const tm: any = {
      query: jest.fn(async (sql: string) => (sql.includes("AS closed") ? [{ closed: false }] : [])),
      getRepository: () => ({ findOne: async () => cart, save: async (x: any) => x }),
    };
    const services: Record<string, any> = {
      manager: { transaction: async (fn: any) => fn(tm) },
      spanishTaxService: { getTerritoryType: () => "peninsula", isTaxExemptAddress: () => false },
      cacheService: { invalidate: async () => undefined },
      cartService: {
        retrieveWithTotals: async () => ({ id: "c1", total: 0, region: {}, payment_sessions: [] }),
        withTransaction: () => ({ refreshAdjustments_ }),
      },
    };
    const req: any = { params: { id: "c1" }, scope: { resolve: (n: string) => services[n] } };
    const next = jest.fn();
    await persistCartPricingOnComplete(req, {} as any, next);
    expect(cart.shipping_methods[0].price).toBe(800);
    // no line price changed: the discounts are not touched
    expect(refreshAdjustments_).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });
});

describe("OrderService.createFromCart", () => {
  it("takes the cart lock and refuses to create the order when the payment differs from the cart", async () => {
    const queries: string[] = [];
    const manager = {
      query: async (sql: string) => {
        queries.push(sql);
        return sql.includes("AS closed") ? [{ closed: false }] : [];
      },
    };
    const self: any = Object.create(OrderService.prototype);
    self.atomicPhase_ = async (fn: any) => fn(manager);
    self.withTransaction = () => self;
    self.cartService_ = {
      withTransaction: () => ({
        retrieveWithTotals: async () => ({
          id: "c1",
          total: 2300,
          region: { currency_code: "eur" },
          payment: { amount: 2000, provider_id: "manual", data: {} },
        }),
      }),
    };
    self.paymentProviderService_ = {};
    await expect(OrderService.prototype.createFromCart.call(self, "c1")).rejects.toMatchObject({
      code: "payment_amount_mismatch",
    });
    expect(queries[0]).toContain("pg_advisory_xact_lock");
  });

  const closingService = (remote: { amount: number; status: string }, totals: { with: number; without: number }) => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    let stripped = false;
    const manager = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes("AS closed")) return [{ closed: false }];
        if (sql.startsWith("UPDATE shipping_method")) {
          stripped = true;
          return [{ id: "sm" }];
        }
        return [];
      },
    };
    const self: any = Object.create(OrderService.prototype);
    self.atomicPhase_ = async (fn: any) => fn(manager);
    self.withTransaction = () => self;
    self.cartService_ = {
      withTransaction: () => ({
        retrieveWithTotals: async () => ({
          id: "c1",
          total: stripped ? totals.without : totals.with,
          region: { currency_code: "eur" },
          payment: { id: "pay", amount: totals.with, provider_id: "stripe", currency_code: "eur", data: { id: "pi_1" } },
        }),
      }),
    };
    self.paymentProviderService_ = {
      retrieveProvider: () => ({
        retrievePayment: async () => ({ id: "pi_1", amount: remote.amount, currency: "eur", status: remote.status }),
      }),
    };
    return { self, queries };
  };

  it("payment confirmed for the total without surcharge: the surcharge goes out and the Payment follows, in the closing transaction", async () => {
    if (!CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED) return;
    const { self, queries } = closingService({ amount: 2000, status: "requires_capture" }, { with: 2300, without: 2000 });
    const native = jest.spyOn(Object.getPrototypeOf(OrderService.prototype), "createFromCart").mockResolvedValue({ id: "o1" } as any);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(OrderService.prototype.createFromCart.call(self, "c1")).resolves.toEqual({ id: "o1" });
    const sqls = queries.map((q) => q.sql);
    expect(sqls[0]).toContain("pg_advisory_xact_lock");
    expect(sqls.some((q) => q.startsWith("UPDATE shipping_method"))).toBe(true);
    const upd = queries.find((q) => q.sql.startsWith("UPDATE payment"));
    expect(upd?.params).toEqual(["pay", 2000]);
    native.mockRestore();
    (console.log as jest.Mock).mockRestore?.();
  });

  it("payment confirmed for any other amount: no order (native createFromCart never runs)", async () => {
    const { self } = closingService({ amount: 1234, status: "requires_capture" }, { with: 2300, without: 2000 });
    const native = jest.spyOn(Object.getPrototypeOf(OrderService.prototype), "createFromCart").mockResolvedValue({ id: "o1" } as any);
    const err = jest.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(OrderService.prototype.createFromCart.call(self, "c1")).rejects.toMatchObject({
      code: "payment_confirmed_amount_mismatch",
    });
    expect(native).not.toHaveBeenCalled();
    expect(String(err.mock.calls[0][0])).toContain("[payment-reconciliation]");
    native.mockRestore();
    err.mockRestore();
  });
});

/**
 * The gate owes the surcharge itself: it settles it from the items under the
 * lock, before comparing, whether or not a settle ever ran. Both values of the
 * business switch are exercised by flipping the single constant.
 */
describe.each([true, false])("the closing gate settles the surcharge first (switch = %s)", (value) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const sync = require("../../utils/cart-payment-sync");
  const original = sync.CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED;
  beforeEach(() => {
    sync.CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED = value;
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    mockSettleSurcharge.mockClear();
  });
  afterEach(() => {
    sync.CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED = original;
    jest.restoreAllMocks();
  });

  /** A cart whose persisted prices lack the 300 owed until the gate settles it. */
  const service = (remoteAmount: number, paymentAmount: number) => {
    let settled = false;
    let stripped = false;
    const events: string[] = [];
    mockSettleSurcharge.mockImplementation(async () => {
      events.push("settle");
      settled = true;
      return true;
    });
    const manager = {
      query: async (sql: string) => {
        if (sql.includes("AS closed")) return [{ closed: false }];
        if (sql.startsWith("UPDATE shipping_method")) {
          stripped = true;
          return [{ id: "sm" }];
        }
        return [];
      },
    };
    const self: any = Object.create(OrderService.prototype);
    self.atomicPhase_ = async (fn: any) => fn(manager);
    self.withTransaction = () => self;
    self.cartService_ = {
      withTransaction: () => ({
        retrieveWithTotals: async () => {
          events.push("read");
          return {
            id: "c1",
            total: settled && !stripped ? 2300 : 2000,
            region: { currency_code: "eur" },
            payment: { id: "pay", amount: paymentAmount, provider_id: "stripe", currency_code: "eur", data: { id: "pi_1" } },
          };
        },
      }),
    };
    self.paymentProviderService_ = {
      retrieveProvider: () => ({
        retrievePayment: async () => ({ id: "pi_1", amount: remoteAmount, currency: "eur", status: "requires_capture" }),
      }),
    };
    return { self, events };
  };

  it("confirmed 2000, owed surcharge 300 (the settle never ran): closes at 2000 when the switch is on, no order when it is off", async () => {
    const { self, events } = service(2000, 2000);
    const native = jest.spyOn(Object.getPrototypeOf(OrderService.prototype), "createFromCart").mockResolvedValue({ id: "o1" } as any);
    const run = OrderService.prototype.createFromCart.call(self, "c1");
    if (value) {
      await expect(run).resolves.toEqual({ id: "o1" });
    } else {
      await expect(run).rejects.toMatchObject({ code: "payment_confirmed_amount_mismatch" });
      expect(native).not.toHaveBeenCalled();
    }
    expect(events[0]).toBe("settle");
    expect(mockSettleSurcharge).toHaveBeenCalledWith(expect.anything(), "c1");
  });

  it("confirmed for the total WITH the surcharge: closes at it, nothing is stripped", async () => {
    const { self } = service(2300, 2300);
    const native = jest.spyOn(Object.getPrototypeOf(OrderService.prototype), "createFromCart").mockResolvedValue({ id: "o1" } as any);
    await expect(OrderService.prototype.createFromCart.call(self, "c1")).resolves.toEqual({ id: "o1" });
    expect(native).toHaveBeenCalledTimes(1);
  });
});
