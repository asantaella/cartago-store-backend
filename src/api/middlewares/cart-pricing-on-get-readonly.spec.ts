import { adjustCartPricingOnGet } from "./cart-pricing-on-get";

/**
 * A read computes the response and nothing else: the container only gives the
 * tax service. Asking for the manager, a cart or payment service would throw.
 */
function run(exempt: boolean, cart: any) {
  const resolved: string[] = [];
  const req: any = {
    scope: {
      resolve: jest.fn((name: string) => {
        resolved.push(name);
        if (name === "spanishTaxService") {
          return {
            isTaxExemptAddress: jest.fn().mockReturnValue(exempt),
            getTerritoryType: jest.fn().mockReturnValue(exempt ? "canarias" : "standard"),
          };
        }
        throw new Error(`A read must not use ${name}`);
      }),
    },
  };
  const json = jest.fn();
  const res: any = { json };
  adjustCartPricingOnGet(req, res, jest.fn());
  res.json({ cart });
  return { resolved, json };
}

const cart = (): any => ({
  id: "c1",
  total: 2420,
  subtotal: 2000,
  tax_total: 420,
  shipping_total: 0,
  gift_card_total: 0,
  items: [{ id: "li", quantity: 1, unit_price: 2420, subtotal: 2420, total: 2420, tax_total: 0 }],
  shipping_methods: [],
  shipping_address: { country_code: "ES", postal_code: "35001" },
  payment_sessions: [{ id: "ps", is_selected: true, amount: 2420, provider_id: "stripe" }],
});

describe("GET cart presentation is read-only", () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => log.mockRestore());

  it.each([true, false])("exempt=%s: only the tax service is resolved, and the response is sent", (exempt) => {
    const { resolved, json } = run(exempt, cart());
    expect(resolved.every((n) => n === "spanishTaxService")).toBe(true);
    expect(json).toHaveBeenCalledTimes(1);
  });

  it("never shows a total different from the amount of the selected payment session", () => {
    const { json } = run(true, cart());
    const shown = json.mock.calls[0][0].cart;
    expect(shown.total).toBe(shown.payment_sessions[0].amount);
  });
});
