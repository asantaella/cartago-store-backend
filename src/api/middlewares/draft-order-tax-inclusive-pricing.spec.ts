import { DraftOrderWorld } from "./__tests__/medusa-draft-order-harness";

/**
 * Regression: draft orders drifted by +-1 cent when the unit price came from the
 * admin UI. The admin sends the catalog price WITHOUT tax (price - included tax);
 * Medusa then stores the line as includes_tax=false, adds 21 % again and rounds
 * (1000 -> 826 -> 999). The totals below come from Medusa's real totals pipeline
 * (see __tests__/medusa-draft-order-harness.ts).
 */

const QUANTITIES = [1, 2, 3, 5];
// 1000 and 2999 drift down, 1050 and 4999 drift up with the unmodified code.
const GROSS_PRICES = [1000, 1050, 1999, 2000, 2999, 4999, 12345];

const FREE_SHIPPING = { id: "so_free", amount: 0 };
const PAID_SHIPPING = { id: "so_paid", amount: 500 };

function newWorld(gross: number, shippingExtra = 150) {
  return new DraftOrderWorld({
    variants: [{ id: "variant_1", gross, shippingExtra }],
    shippingOptions: [FREE_SHIPPING, PAID_SHIPPING],
  });
}

function expectExactTotal(cart: any, gross: number, quantity: number) {
  expect(cart.shipping_total).toBe(0);
  expect(cart.shipping_methods[0].price).toBe(0);
  expect(cart.shipping_methods[0].data.shipping_extra_total).toBe(0);
  expect(cart.total).toBe(gross * quantity);
}

describe("draft order totals with tax-inclusive catalog prices", () => {
  describe.each(GROSS_PRICES)("catalog price %i", (gross) => {
    describe.each(QUANTITIES)("quantity %i", (quantity) => {
      it("creation: free shipping + variant surcharge totals price x quantity", async () => {
        const world = newWorld(gross);
        const adminPrice = await world.adminUnitPrice("variant_1");

        const draft = await world.createDraftOrder({
          items: [{ variant_id: "variant_1", quantity, unit_price: adminPrice }],
          shippingOptionId: FREE_SHIPPING.id,
        });

        expectExactTotal(draft.cart, gross, quantity);
        expect(world.persistedPaymentAmount()).toBe(draft.cart.total);
        // Re-reading the stored draft order must give the same total.
        expectExactTotal(await world.reread(), gross, quantity);
      });

      it("add line item: totals price x quantity", async () => {
        const world = newWorld(gross);
        await world.createDraftOrder({
          items: [{ variant_id: "variant_1", quantity: 1 }],
          shippingOptionId: FREE_SHIPPING.id,
        });
        const adminPrice = await world.adminUnitPrice("variant_1");

        const draft = await world.addLineItem({
          variant_id: "variant_1",
          quantity,
          unit_price: adminPrice,
        });

        // 1 catalog unit (native, tax included) + `quantity` units added.
        expectExactTotal(draft.cart, gross, quantity + 1);
        expect(world.persistedPaymentAmount()).toBe(draft.cart.total);
        expectExactTotal(await world.reread(), gross, quantity + 1);
      });

      it("quantity change: totals price x quantity without drift on repeats", async () => {
        const world = newWorld(gross);
        const adminPrice = await world.adminUnitPrice("variant_1");
        const draft = await world.createDraftOrder({
          items: [{ variant_id: "variant_1", quantity: 1, unit_price: adminPrice }],
          shippingOptionId: FREE_SHIPPING.id,
        });
        const lineId = draft.cart.items[0].id;

        for (const next of [quantity, 1, quantity, quantity + 1, quantity]) {
          const updated = await world.updateLineItem(lineId, { quantity: next });
          expectExactTotal(updated.cart, gross, next);
          expect(world.persistedPaymentAmount()).toBe(updated.cart.total);
          expectExactTotal(await world.reread(), gross, next);
        }
      });
    });
  });
});
