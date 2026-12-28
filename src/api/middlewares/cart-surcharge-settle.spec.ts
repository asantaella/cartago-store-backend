import { settleShippingSurcharge } from "./cart-pricing-db-update";

const cartWith = (type: string, price: number) => ({
  id: "c1",
  type,
  items: [{ id: "li", quantity: 2, variant: { shipping_option_price_extra: 150 } }],
  discounts: [{ rule: { type: "free_shipping" } }],
  shipping_methods: [{ id: "sm", price, data: {}, shipping_option: { amount: 500 } }],
});

const manager = (cart: unknown) => {
  const save = jest.fn(async (e: unknown) => e);
  const findOne = jest.fn(async () => cart);
  const repo = { save, findOne };
  return { tm: { getRepository: () => repo }, save, findOne };
};

describe("settleShippingSurcharge (what the closing gate settles before comparing)", () => {
  beforeEach(() => jest.spyOn(console, "log").mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it("persists SUM(extra x quantity) on a free shipping cart and says it changed something", async () => {
    const cart = cartWith("default", 0);
    const { tm, save } = manager(cart);
    await expect(settleShippingSurcharge(tm, "c1")).resolves.toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(cart.shipping_methods[0].price).toBe(300);
  });

  it("is idempotent: a second call changes nothing", async () => {
    const cart = cartWith("default", 0);
    const { tm, save } = manager(cart);
    await settleShippingSurcharge(tm, "c1");
    save.mockClear();
    await expect(settleShippingSurcharge(tm, "c1")).resolves.toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it("leaves a draft order cart alone", async () => {
    const cart = cartWith("draft_order", 0);
    const { tm, save } = manager(cart);
    await expect(settleShippingSurcharge(tm, "c1")).resolves.toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(cart.shipping_methods[0].price).toBe(0);
  });

  it("a cart that does not exist is not an error", async () => {
    const { tm } = manager(null);
    await expect(settleShippingSurcharge(tm, "nope")).resolves.toBe(false);
  });
});
