import { OrderInvoice } from "../../types/order-invoice.model";
import { getNifCifLabel } from "../nif-cif-label";

describe("fiscal ID label", () => {
  it.each(["es", "ES", "", undefined, null])("uses NIF/CIF for %p", (code) => {
    expect(getNifCifLabel(code)).toBe("NIF/CIF");
  });

  it.each(["de", "DE", "pt", "fr", "it"])(
    "uses Identificación fiscal for %s",
    (code) => {
      expect(getNifCifLabel(code)).toBe("Identificación fiscal");
    },
  );

  it("follows the order billing country, not the shipping one", () => {
    const order = {
      shipping_address: { country_code: "es" },
      billing_address: { country_code: "de" },
    } as any;

    expect(new OrderInvoice(order).getCustomerNifCifLabel()).toBe(
      "Identificación fiscal",
    );
  });
});
