import { CartService as MedusaCartService } from "@medusajs/medusa";
import CartService from "../cart";

function build(opts: { activeRows: unknown[]; cart: any }) {
  const query = jest.fn(async (sql: string) =>
    sql.startsWith("SELECT id FROM payment") ? opts.activeRows : [],
  );
  const manager: any = { query };
  const svc: any = Object.create(CartService.prototype);
  svc.atomicPhase_ = async (work: any) => work(manager);
  svc.withTransaction = () => ({ retrieveWithTotals: async () => opts.cart });
  return { svc, query };
}

const authorized = (over: Record<string, any> = {}): any => ({
  id: "c1",
  total: 2300,
  region: { currency_code: "eur" },
  payment_session: {
    provider_id: "stripe",
    status: "authorized",
    data: { id: "pi_1" },
  },
  payment: {
    id: "pay_1",
    provider_id: "stripe",
    amount: 2300,
    currency_code: "eur",
    data: { id: "pi_1" },
    canceled_at: null,
  },
  ...over,
});

describe("CartService.authorizePayment (retry with another idempotency key)", () => {
  let native: jest.SpyInstance;
  beforeEach(() => {
    native = jest
      .spyOn(MedusaCartService.prototype, "authorizePayment")
      .mockResolvedValue({ id: "native" } as any);
  });
  afterEach(() => native.mockRestore());

  it("reuses the active Payment of the same cart, attempt, currency and amount: no provider call, no second Payment", async () => {
    const { svc } = build({ activeRows: [{ id: "pay_1" }], cart: authorized() });
    const cart = await svc.authorizePayment("c1", { cart_id: "c1", idempotency_key: "other" });
    expect(cart.id).toBe("c1");
    expect(native).not.toHaveBeenCalled();
  });

  it.each([
    ["another attempt", authorized({ payment: { provider_id: "stripe", amount: 2300, currency_code: "eur", data: { id: "pi_2" } } })],
    ["another amount", authorized({ payment: { provider_id: "stripe", amount: 2000, currency_code: "eur", data: { id: "pi_1" } } })],
    ["another currency", authorized({ payment: { provider_id: "stripe", amount: 2300, currency_code: "usd", data: { id: "pi_1" } } })],
    ["the loaded Payment is not the active one (an earlier, identical one)", authorized({ payment: { id: "pay_old", provider_id: "stripe", amount: 2300, currency_code: "eur", data: { id: "pi_1" }, canceled_at: null } })],
    ["the loaded Payment is cancelled", authorized({ payment: { id: "pay_1", provider_id: "stripe", amount: 2300, currency_code: "eur", data: { id: "pi_1" }, canceled_at: new Date() } })],
    ["session not authorized", authorized({ payment_session: { provider_id: "stripe", status: "pending", data: { id: "pi_1" } } })],
  ])("%s: native behaviour, nothing reused", async (_label, cart) => {
    const { svc } = build({ activeRows: [{ id: "pay_1" }], cart });
    await svc.authorizePayment("c1", { cart_id: "c1" });
    expect(native).toHaveBeenCalledTimes(1);
  });

  it("no active Payment: native behaviour", async () => {
    const { svc } = build({ activeRows: [], cart: authorized() });
    await svc.authorizePayment("c1", { cart_id: "c1" });
    expect(native).toHaveBeenCalledTimes(1);
  });
});
