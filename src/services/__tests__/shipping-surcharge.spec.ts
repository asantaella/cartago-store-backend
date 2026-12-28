import ShippingSurchargeService from "../shipping-surcharge";

describe("ShippingSurchargeService", () => {
  it("applies the variant surcharge idempotently", () => {
    const service = new ShippingSurchargeService();
    const cart: any = {
      items: [
        { quantity: 2, variant: { shipping_option_price_extra: 150 } },
        { quantity: 1, variant: { shipping_option_price_extra: 75 } },
      ],
      shipping_methods: [{ price: 1000, data: {} }],
    };

    service.apply(cart);
    service.apply(cart);

    expect(cart.shipping_methods[0].price).toBe(1375);
    expect(cart.shipping_methods[0].data).toEqual({
      base_price: 1000,
      shipping_extra_total: 375,
    });
  });

  it("does not apply the variant surcharge when the selected shipping price is zero", () => {
    const service = new ShippingSurchargeService();
    const cart: any = {
      items: [{ quantity: 2, variant: { shipping_option_price_extra: 300 } }],
      shipping_methods: [{ price: 0, data: {} }],
    };

    service.apply(cart);
    service.apply(cart);

    expect(cart.shipping_methods[0].price).toBe(0);
    expect(cart.shipping_methods[0].data).toEqual({
      base_price: 0,
      shipping_extra_total: 0,
    });
  });

  it("removes a surcharge previously applied over a zero-priced shipping option", () => {
    const service = new ShippingSurchargeService();
    const cart: any = {
      items: [{ quantity: 1, variant: { shipping_option_price_extra: 300 } }],
      shipping_methods: [
        { price: 300, data: { base_price: 0, shipping_extra_total: 300 } },
      ],
    };

    service.apply(cart);

    expect(cart.shipping_methods[0].price).toBe(0);
    expect(cart.shipping_methods[0].data.shipping_extra_total).toBe(0);
  });

  it("charges only the surcharge when a free shipping discount zeroed the shipping price", () => {
    const service = new ShippingSurchargeService();
    const cart: any = {
      items: [{ quantity: 1, variant: { shipping_option_price_extra: 300 } }],
      shipping_methods: [
        {
          price: 0,
          data: { base_price: 500, free_shipping: true },
        },
      ],
    };

    service.apply(cart);
    service.apply(cart);

    expect(cart.shipping_methods[0].price).toBe(300);
    expect(cart.shipping_methods[0].data.base_price).toBe(500);
    expect(cart.shipping_methods[0].data.shipping_extra_total).toBe(300);
  });

  it("takes the base price from the shipping option on the first free shipping pass", () => {
    const service = new ShippingSurchargeService();
    const cart: any = {
      discounts: [{ rule: { type: "free_shipping" } }],
      items: [{ quantity: 2, variant: { shipping_option_price_extra: 150 } }],
      shipping_methods: [
        { price: 0, data: {}, shipping_option: { amount: 500 } },
      ],
    };

    service.apply(cart);
    service.apply(cart);

    expect(cart.shipping_methods[0].price).toBe(300);
    expect(cart.shipping_methods[0].data).toEqual({
      base_price: 500,
      shipping_extra_total: 300,
    });
  });

  it("recharges the surcharge on drafts saved free of it by the previous rule", () => {
    const service = new ShippingSurchargeService();
    const cart: any = {
      items: [{ quantity: 1, variant: { shipping_option_price_extra: 300 } }],
      shipping_methods: [
        { price: 0, data: { base_price: 500, shipping_extra_total: 300 } },
      ],
    };

    service.apply(cart);

    expect(cart.shipping_methods[0].price).toBe(300);
  });

  it("keeps a free shipping discount on a zero-priced option at zero", () => {
    const service = new ShippingSurchargeService();
    const cart: any = {
      discounts: [{ rule: { type: "free_shipping" } }],
      items: [{ quantity: 1, variant: { shipping_option_price_extra: 300 } }],
      shipping_methods: [
        { price: 0, data: {}, shipping_option: { amount: 0 } },
      ],
    };

    service.apply(cart);

    expect(cart.shipping_methods[0].price).toBe(0);
    expect(cart.shipping_methods[0].data.shipping_extra_total).toBe(0);
  });
});
