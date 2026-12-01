import { isOrderInCustomerWarningList } from "../customer-warning-list";

describe("customer warning list matching", () => {
  it("matches an order through its direct warning-listed customer", () => {
    expect(
      isOrderInCustomerWarningList({ customer: { in_warning_list: true } }, []),
    ).toBe(true);
  });

  it("does not treat a blacklisted direct customer as warning-listed", () => {
    expect(
      isOrderInCustomerWarningList({ customer: { in_black_list: true } }, []),
    ).toBe(false);
  });

  it("matches an order by normalized email", () => {
    expect(
      isOrderInCustomerWarningList(
        { email: "rival@example.com" },
        [{ email: " RIVAL@Example.com " }],
      ),
    ).toBe(true);
  });

  it("matches an order by a Spanish phone with the country prefix", () => {
    expect(
      isOrderInCustomerWarningList(
        { shipping_address: { country_code: "ES", phone: "+34 612 345 678" } },
        [{ phone: "612345678" }],
      ),
    ).toBe(true);
  });

  it("matches an order by NIF/CIF on the billing address", () => {
    expect(
      isOrderInCustomerWarningList(
        { billing_address: { metadata: { nif_cif: "b-1234 5678" } } },
        [{ metadata: { nif_cif: "B12345678" } }],
      ),
    ).toBe(true);
  });

  it("returns false when nothing matches", () => {
    expect(
      isOrderInCustomerWarningList(
        { email: "a@example.com" },
        [{ email: "b@example.com" }],
      ),
    ).toBe(false);
  });
});
