import { keepingSessionAgreement } from "./cart-pricing-helpers";

const cartOf = (sessionAmount: number | null, total = 2000): any => ({
  id: "c1",
  total,
  items: [{ unit_price: 2420 }],
  payment_sessions:
    sessionAmount === null ? [] : [{ id: "ps", is_selected: true, amount: sessionAmount }],
});
const present = (cart: any) => () => {
  cart.total = 2300;
  cart.items[0].unit_price = 2000;
};

describe("keepingSessionAgreement", () => {
  it("presentation that differs from the selected session is dropped", () => {
    const cart = cartOf(2420, 2420);
    keepingSessionAgreement(cart, present(cart));
    expect(cart.total).toBe(2420);
    expect(cart.items[0].unit_price).toBe(2420);
  });

  it("presentation that agrees with the selected session stays", () => {
    const cart = cartOf(2300, 2420);
    keepingSessionAgreement(cart, present(cart));
    expect(cart.total).toBe(2300);
    expect(cart.items[0].unit_price).toBe(2000);
  });

  it("without a selected session the presentation stays", () => {
    const cart = cartOf(null, 2420);
    keepingSessionAgreement(cart, present(cart));
    expect(cart.total).toBe(2300);
  });

  it("works when the presentation is asynchronous", async () => {
    const cart = cartOf(2420, 2420);
    await keepingSessionAgreement(cart, async () => present(cart)());
    expect(cart.total).toBe(2420);
  });
});
