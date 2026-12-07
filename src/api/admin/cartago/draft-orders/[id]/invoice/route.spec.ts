import { GET } from "./route";
import { DraftOrderProformaError } from "../../../../../../services/invoice-pdf-generator";

function makeRequest(generateDraftOrderProforma: jest.Mock) {
  const req: any = {
    params: { id: "dorder_1" },
    scope: {
      resolve: jest.fn((name: string) => {
        if (name !== "invoicePdfGeneratorService") {
          throw new Error(`Unexpected resolve ${name}`);
        }
        return { generateDraftOrderProforma };
      }),
    },
  };
  const res: any = {
    set: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    end: jest.fn().mockReturnThis(),
  };
  return { req, res };
}

describe("GET /admin/cartago/draft-orders/:id/invoice", () => {
  it("returns the proforma PDF with its file name", async () => {
    const buffer = Buffer.from("pdf-bytes");
    const generate = jest.fn().mockResolvedValue({
      buffer,
      fileName: "Cartago4x4_proforma_D-45.pdf",
    });
    const { req, res } = makeRequest(generate);

    await GET(req, res);

    expect(generate).toHaveBeenCalledWith("dorder_1");
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({
        "Content-Type": "application/pdf",
        "Content-Disposition":
          'attachment; filename="Cartago4x4_proforma_D-45.pdf"',
        "Content-Length": buffer.length,
      }),
    );
    expect(res.end).toHaveBeenCalledWith(buffer);
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each([
    [404, "Draft order with id: dorder_1 was not found"],
    [409, "Draft order dorder_1 is completed; use /admin/orders/order_9/invoice"],
    [422, "Draft order has no items"],
    [422, "Draft order has no billing or shipping address"],
  ] as const)("maps proforma error to %i", async (status, message) => {
    const { req, res } = makeRequest(
      jest.fn().mockRejectedValue(new DraftOrderProformaError(status, message)),
    );

    await GET(req, res);

    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.json).toHaveBeenCalledWith({ message });
    expect(res.end).not.toHaveBeenCalled();
  });

  it("returns 500 for unexpected errors", async () => {
    const { req, res } = makeRequest(
      jest.fn().mockRejectedValue(new Error("boom")),
    );
    jest.spyOn(console, "error").mockImplementation(() => undefined);

    await GET(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      message: "Failed to generate draft order proforma",
    });
  });
});
