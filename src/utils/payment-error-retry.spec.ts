import { Client } from "@medusajs/medusa-js";
import { cartNotSettled, cartLockedByPayment, sessionOutOfDate } from "./cart-payment-sync";

// The storefront talks to this backend with @medusajs/medusa-js, which retries
// network errors, 409 and 5xx on its own. A recoverable error that is retried
// by itself would repeat a mutation that already happened (a duplicated line).
describe("recoverable payment errors are never retried by the store client", () => {
  const client = new Client({ baseUrl: "http://localhost:9000", maxRetries: 3 }) as unknown as {
    shouldRetryCondition: (error: unknown, attempt: number, max: number) => boolean;
  };

  it.each([
    ["sessionOutOfDate", sessionOutOfDate()],
    ["cartNotSettled", cartNotSettled()],
    ["cartLockedByPayment", cartLockedByPayment()],
  ])("%s answers HTTP 422", (_n, error) => {
    expect(error.type).toBe("payment_authorization_error");
  });

  it("the client does not retry a 422", () => {
    expect(client.shouldRetryCondition({ response: { status: 422 } }, 1, 3)).toBe(false);
  });

  it("while it does retry what it is meant to (so the check is not vacuous)", () => {
    expect(client.shouldRetryCondition({ response: { status: 409 } }, 1, 3)).toBe(true);
    expect(client.shouldRetryCondition({ response: { status: 502 } }, 1, 3)).toBe(true);
    expect(client.shouldRetryCondition({}, 1, 3)).toBe(true);
  });
});
