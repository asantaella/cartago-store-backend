import { DraftOrderWorld } from "./__tests__/medusa-draft-order-harness";

/**
 * Behaviour that must not change when catalog prices are stored tax-inclusive:
 * manual prices, custom items, discounts, paid shipping and tax-exempt zones.
 * Totals come from Medusa's real totals pipeline (see the harness).
 */

const GROSS = 1000;
const EXTRA = 150;
const FREE = { id: "so_free", amount: 0 };
const PAID = { id: "so_paid", amount: 500 };
const DISCOUNTS = [
  { id: "disc_pct", type: "percentage" as const, value: 10 },
  { id: "disc_free_ship", type: "free_shipping" as const },
];

function newWorld(gross = GROSS) {
  return new DraftOrderWorld({
    variants: [{ id: "variant_1", gross, shippingExtra: EXTRA }],
    shippingOptions: [FREE, PAID],
    discounts: DISCOUNTS,
  });
}

const totalsOf = (cart: any) => ({
  subtotal: cart.subtotal,
  discount_total: cart.discount_total,
  shipping_total: cart.shipping_total,
  tax_total: cart.tax_total,
  total: cart.total,
});

/** Same cart built the way Medusa does natively for a catalog line (no unit_price). */
async function nativeCatalogTotals(
  build: (world: DraftOrderWorld) => void,
  options: { shipping: string; quantity: number; postalCode?: string },
) {
  const world = newWorld();
  build(world);
  const draft = await world.createDraftOrder({
    items: [{ variant_id: "variant_1", quantity: options.quantity }],
    shippingOptionId: options.shipping,
    postalCode: options.postalCode,
  });
  return totalsOf(draft.cart);
}

describe("draft order pricing regressions", () => {
  describe("prices that are not the catalog price keep Medusa's tax-exclusive semantics", () => {
    it("keeps a manual price different from the catalog price", async () => {
      const world = newWorld();
      const draft = await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity: 2, unit_price: 1250 }],
        shippingOptionId: FREE.id,
      });

      const [line] = world.persistedItems();
      expect(line.unit_price).toBe(1250);
      expect(line.includes_tax).toBe(false);
      expect(draft.cart.subtotal).toBe(2500);
      expect(draft.cart.total).toBe(2500 + Math.round(2500 * 0.21));
      expect((await world.reread()).total).toBe(draft.cart.total);
    });

    it("keeps a manual price when a line is added", async () => {
      const world = newWorld();
      await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity: 1 }],
        shippingOptionId: FREE.id,
      });

      const draft = await world.addLineItem({
        variant_id: "variant_1",
        quantity: 3,
        unit_price: 777,
      });

      const added = world.persistedItems().find((i) => i.unit_price === 777)!;
      expect(added.includes_tax).toBe(false);
      expect(draft.cart.total).toBe(
        GROSS + 3 * 777 + Math.round(3 * 777 * 0.21),
      );
    });

    it("keeps a custom item without variant", async () => {
      const world = newWorld();
      const draft = await world.createDraftOrder({
        items: [{ quantity: 2, unit_price: 3000, title: "Custom" }],
        shippingOptionId: FREE.id,
      });

      const [line] = world.persistedItems();
      expect(line.unit_price).toBe(3000);
      expect(line.includes_tax).toBeFalsy();
      expect(draft.cart.total).toBe(6000 + Math.round(6000 * 0.21));
    });

    it("keeps a manual price sent when editing a line", async () => {
      const world = newWorld();
      const adminPrice = await world.adminUnitPrice("variant_1");
      const draft = await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity: 2, unit_price: 1250 }],
        shippingOptionId: FREE.id,
      });
      void adminPrice;

      const updated = await world.updateLineItem(draft.cart.items[0].id, {
        unit_price: 1500,
        quantity: 2,
      });

      expect(world.persistedItems()[0].unit_price).toBe(1500);
      expect(updated.cart.subtotal).toBe(3000);
    });
  });

  describe("editing a catalog line", () => {
    it("re-sending the tax-exclusive catalog price keeps the catalog price", async () => {
      const world = newWorld();
      const adminPrice = await world.adminUnitPrice("variant_1");
      const draft = await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity: 1, unit_price: adminPrice }],
        shippingOptionId: FREE.id,
      });

      const updated = await world.updateLineItem(draft.cart.items[0].id, {
        quantity: 3,
        unit_price: adminPrice,
      });

      const [line] = world.persistedItems();
      expect(line.unit_price).toBe(GROSS);
      expect(line.includes_tax).toBe(true);
      expect(updated.cart.total).toBe(GROSS * 3);
      expect((await world.reread()).total).toBe(GROSS * 3);
    });

    it("stores consistent price metadata for the catalog line", async () => {
      const world = newWorld();
      const adminPrice = await world.adminUnitPrice("variant_1");
      await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity: 1, unit_price: adminPrice }],
        shippingOptionId: FREE.id,
      });

      expect(world.persistedItems()[0].metadata).toEqual({
        original_unit_price: GROSS,
        adjusted_unit_price: adminPrice,
      });
    });
  });

  describe("shipping", () => {
    it("paid shipping keeps its price plus the variant surcharge", async () => {
      const world = newWorld();
      const adminPrice = await world.adminUnitPrice("variant_1");
      const draft = await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity: 3, unit_price: adminPrice }],
        shippingOptionId: PAID.id,
      });

      expect(draft.cart.shipping_methods[0].price).toBe(500 + EXTRA * 3);
      expect(draft.cart.total).toBe(GROSS * 3 + 500 + EXTRA * 3);
      expect((await world.reread()).total).toBe(draft.cart.total);
      expect(world.persistedPaymentAmount()).toBe(draft.cart.total);
    });

    it("free shipping discount: Medusa totals leave shipping at 0 and the total is the catalog price", async () => {
      const world = newWorld();
      world.addDiscount("disc_free_ship");
      const adminPrice = await world.adminUnitPrice("variant_1");
      const draft = await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity: 3, unit_price: adminPrice }],
        shippingOptionId: PAID.id,
      });

      // NewTotalsService zeroes the shipping totals when a free_shipping
      // discount is present, surcharge included.
      expect(draft.cart.shipping_total).toBe(0);
      expect(draft.cart.total).toBe(GROSS * 3);
      expect((await world.reread()).total).toBe(GROSS * 3);
    });
  });

  describe("discounts: admin price gives the same totals as the native catalog line", () => {
    it.each([1, 3])("10 %% discount, quantity %i", async (quantity) => {
      const expected = await nativeCatalogTotals(
        (world) => world.addDiscount("disc_pct"),
        { shipping: FREE.id, quantity },
      );

      const world = newWorld();
      world.addDiscount("disc_pct");
      const adminPrice = await world.adminUnitPrice("variant_1");
      const draft = await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity, unit_price: adminPrice }],
        shippingOptionId: FREE.id,
      });

      expect(totalsOf(draft.cart)).toEqual(expected);
      expect(draft.cart.discount_total).toBeGreaterThan(0);
      expect(totalsOf(await world.reread())).toEqual(expected);
    });

    // Values observed with the real DiscountService on a real Medusa backend
    // (10 % of the tax-exclusive subtotal, not of the gross price).
    it.each([
      [1, 83],
      [3, 248],
    ])("native 10 %% adjustment for quantity %i is %i", async (quantity, adjustment) => {
      const world = newWorld();
      world.addDiscount("disc_pct");
      const draft = await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity }],
        shippingOptionId: FREE.id,
      });
      expect(draft.cart.discount_total).toBe(adjustment);
      expect(world.persistedItems()[0].adjustments[0].amount).toBe(adjustment);
    });
  });

  describe.each([
    ["Canarias", "35001"],
    ["Ceuta", "51001"],
    ["Melilla", "52001"],
  ])("tax-exempt zone %s", (_name, postalCode) => {
    const quantity = 3;
    const withoutTax = Math.round(GROSS / 1.21);

    it("keeps the tax-exclusive price (unchanged by the catalog gross normalization)", async () => {
      const world = newWorld();
      const adminPrice = await world.adminUnitPrice("variant_1");
      const draft = await world.createDraftOrder({
        items: [{ variant_id: "variant_1", quantity, unit_price: adminPrice }],
        shippingOptionId: FREE.id,
        postalCode,
      });

      expect(draft.cart.items[0].unit_price).toBe(adminPrice);
      expect(draft.cart.items[0].includes_tax).toBe(false);
      expect(draft.cart.total).toBe(withoutTax * quantity);
      expect(draft.cart.shipping_total).toBe(0);
      expect((await world.reread()).total).toBe(draft.cart.total);
      expect(world.persistedPaymentAmount()).toBe(draft.cart.total);
    });

    // PENDING DECISION (same result on the base commit, not a regression): a
    // line created in an exempt zone keeps the tax-exclusive price, so moving
    // the address back to a standard zone gives 1999 instead of 2000 for 2 units.
    it.todo("recovers the exact catalog total when the address returns to a standard zone");
  });
});
