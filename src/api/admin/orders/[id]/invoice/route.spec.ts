import { GET } from "./route";

describe("GET /admin/orders/:id/invoice", () => {
  it("sends the generated invoice file name in Content-Disposition", async () => {
    const buffer = Buffer.from("pdf-bytes");
    const generateInvoice = jest.fn().mockResolvedValue({
      buffer,
      fileName: "Cartago4x4_factura_123_2026-00123.pdf",
    });
    const req: any = {
      params: { id: "order_1" },
      scope: { resolve: jest.fn(() => ({ generateInvoice })) },
    };
    const res: any = {
      set: jest.fn().mockReturnThis(),
      status: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
      end: jest.fn().mockReturnThis(),
    };

    await GET(req, res);

    expect(generateInvoice).toHaveBeenCalledWith("order_1");
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({
        "Content-Type": "application/pdf",
        "Content-Disposition":
          'attachment; filename="Cartago4x4_factura_123_2026-00123.pdf"',
        "Content-Length": buffer.length,
      }),
    );
    expect(res.end).toHaveBeenCalledWith(buffer);
  });
});
