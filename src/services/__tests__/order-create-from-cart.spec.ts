import { OrderService as MedusaOrderService } from "@medusajs/medusa";
import OrderService from "../order";

describe("OrderService.createFromCart", () => {
  it("passes the cart ID to the native method, never the stale object the caller loaded", async () => {
    const native = jest
      .spyOn(MedusaOrderService.prototype, "createFromCart")
      .mockResolvedValue({ id: "order_1" } as any);
    const tm: any = {
      query: jest.fn(async (sql: string) => (sql.includes("AS closed") ? [{ closed: true }] : [])),
    };
    const svc: any = Object.create(OrderService.prototype);
    svc.atomicPhase_ = async (work: any) => work(tm);
    svc.withTransaction = () => svc;
    const stale: any = { id: "c1", total: 2420, shipping_methods: [{ price: 0 }] };

    await svc.createFromCart(stale);

    expect(native).toHaveBeenCalledWith("c1");
    expect(native.mock.calls[0][0]).not.toBe(stale);
    native.mockRestore();
  });
});
