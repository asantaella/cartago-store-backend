import { config } from "./middlewares";
import { discardReservedShippingMethodData } from "./middlewares/sanitize-shipping-method-data";
import { blockEconomicChangeAfterPayment } from "./middlewares/cart-confirmed-payment-guard";

// Medusa runs the middlewares of src/api/middlewares.ts BEFORE it parses the body of its own routes:
// whoever reads req.body must parse it first (found with the real routes: the body was undefined).
describe("middlewares that read the request body parse it first", () => {
  it.each([
    ["the reserved shipping data sanitizer", discardReservedShippingMethodData],
    ["the confirmed payment guard", blockEconomicChangeAfterPayment],
  ])("%s runs after a JSON body parser", (_name, middleware) => {
    const route = (config.routes ?? []).find((r) => (r.middlewares ?? []).includes(middleware as never));
    expect(route).toBeDefined();
    const list = route!.middlewares as unknown[];
    const parser = list.findIndex((m) => typeof m === "function" && (m as { name?: string }).name === "jsonParser");
    expect(parser).toBeGreaterThanOrEqual(0);
    expect(parser).toBeLessThan(list.indexOf(middleware));
  });
});
