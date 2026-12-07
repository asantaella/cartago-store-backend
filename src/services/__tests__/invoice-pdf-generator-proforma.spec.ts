jest.mock("pdfmake", () => jest.fn());

import pdfmake from "pdfmake";
import InvoicePdfGeneratorService, {
  DraftOrderProformaError,
} from "../invoice-pdf-generator";

const mockedPdfmake = jest.mocked(pdfmake);

function customerText(definition: any): string {
  return definition.content[0].table.body[0][0].columns[1].text
    .map((part: any) => part.text)
    .join("");
}

function summaryRows(definition: any): any[] {
  return definition.content[0].table.body[1][0].stack[1].table.body;
}

function footerText(definition: any, currentPage: number, pageCount: number) {
  return JSON.stringify(definition.footer(currentPage, pageCount));
}

describe("InvoicePdfGeneratorService.generateDraftOrderProforma", () => {
  let cart: any;
  let draftOrder: any;
  let pdfDefinition: any;
  let cartService: any;
  let draftOrderService: any;
  let invoiceNumberGeneratorService: any;
  let service: InvoicePdfGeneratorService;

  beforeEach(() => {
    cart = {
      id: "cart_1",
      region: { currency_code: "eur" },
      billing_address: {
        address_1: "1 Main Street",
        city: "Cartagena",
        country_code: "es",
        postal_code: "30205",
        province: "Murcia",
        metadata: {},
      },
      shipping_address: {
        first_name: "Ada",
        last_name: "Lovelace",
        address_1: "2 Ship Road",
        city: "Murcia",
        country_code: "es",
        postal_code: "30001",
        province: "Murcia",
        metadata: {},
      },
      items: [
        {
          includes_tax: false,
          quantity: 2,
          subtotal: 10000,
          tax_total: 2100,
          tax_lines: [{ rate: 21 }],
          title: "Draft item",
          variant: { product: { categories: [] } },
        },
      ],
      shipping_methods: [],
      shipping_total: 500,
      shipping_tax_total: 105,
      subtotal: 10000,
      tax_total: 2205,
      total: 12705,
      discount_total: 0,
      gift_card_total: 0,
    };
    draftOrder = {
      id: "dorder_1",
      display_id: 45,
      status: "open",
      cart_id: "cart_1",
      created_at: "2026-11-01T10:00:00.000Z",
    };

    const handlers: Record<string, (chunk?: Buffer) => void> = {};
    const pdfDocument: any = {
      on: jest.fn((event: string, callback: (chunk?: Buffer) => void) => {
        handlers[event] = callback;
        return pdfDocument;
      }),
      end: jest.fn(() => {
        handlers.data(Buffer.from("pdf"));
        handlers.end();
      }),
    };
    (mockedPdfmake as jest.Mock).mockImplementation(
      () =>
        ({
          createPdfKitDocument: jest.fn((definition: any) => {
            pdfDefinition = definition;
            return pdfDocument;
          }),
        }) as any,
    );

    cartService = {
      retrieveWithTotals: jest.fn(async () => cart),
    };
    draftOrderService = {
      retrieve: jest.fn(async () => draftOrder),
    };
    invoiceNumberGeneratorService = {
      getCounter: jest.fn().mockResolvedValue(1),
      formatInvoiceNumber: jest.fn().mockReturnValue("2026-00002"),
    };
    service = new InvoicePdfGeneratorService({
      orderService: { retrieveWithTotals: jest.fn() },
      cartService,
      draftOrderService,
      invoiceNumberGeneratorService,
    } as any);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("renders a proforma with D-number, file name and fiscal legend without touching the invoice counter", async () => {
    cart.billing_address.metadata.invoice_date = "2026-11-20T00:00:00.000Z";

    const result = await service.generateDraftOrderProforma("dorder_1");

    expect(result.fileName).toBe("Cartago4x4_proforma_D-45.pdf");
    expect(result.buffer.toString()).toBe("pdf");
    const text = customerText(pdfDefinition);
    expect(text).toContain("Documento: Factura proforma");
    expect(text).toContain("Nº proforma: D-45");
    expect(text).toContain("Fecha proforma: 20/11/2026");
    expect(text).not.toContain("Nº factura");
    expect(footerText(pdfDefinition, 1, 1)).toContain(
      "Documento sin validez fiscal",
    );
    expect(invoiceNumberGeneratorService.getCounter).not.toHaveBeenCalled();
    expect(cartService.retrieveWithTotals).toHaveBeenCalledWith(
      "cart_1",
      expect.objectContaining({
        relations: expect.arrayContaining(["items", "billing_address"]),
      }),
    );
  });

  it("uses the generation date when no invoice_date metadata exists", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-07T12:00:00.000Z") });

    await service.generateDraftOrderProforma("dorder_1");

    expect(customerText(pdfDefinition)).toContain("Fecha proforma: 07/12/2026");
  });

  it("uses cart totals and honors billing metadata overrides", async () => {
    let rows = summaryRows(
      (await service.generateDraftOrderProforma("dorder_1"), pdfDefinition),
    );
    expect(rows.find((r: any[]) => r[0].text === "TOTAL:")[1].text).toBe(
      "€127.05",
    );
    expect(rows.find((r: any[]) => r[0].text === "ENVÍO:")[1].text).toBe(
      "€5.00",
    );

    cart.billing_address.metadata.order_taxes_total = "20.004";
    cart.billing_address.metadata.order_total = 125.5;
    await service.generateDraftOrderProforma("dorder_1");
    rows = summaryRows(pdfDefinition);
    expect(
      rows.find((r: any[]) => r[0].text.startsWith("IVA "))[1].text,
    ).toBe("€20.00");
    expect(rows.find((r: any[]) => r[0].text === "TOTAL:")[1].text).toBe(
      "€125.50",
    );
  });

  it("rejects invalid billing metadata overrides like orders do", async () => {
    cart.billing_address.metadata.order_total = "abc";

    await expect(
      service.generateDraftOrderProforma("dorder_1"),
    ).rejects.toThrow("Invalid billing address metadata order_total");
  });

  it("falls back to the shipping address when the billing address is missing", async () => {
    cart.billing_address = null;

    await service.generateDraftOrderProforma("dorder_1");

    const text = customerText(pdfDefinition);
    expect(text).toContain("2 Ship Road");
    expect(text).toContain("C.P: 30001");
  });

  it("rejects a completed draft order with 409 pointing to the order invoice", async () => {
    draftOrder.status = "completed";
    draftOrder.order_id = "order_9";

    const error = await service
      .generateDraftOrderProforma("dorder_1")
      .catch((e) => e);

    expect(error).toBeInstanceOf(DraftOrderProformaError);
    expect(error.status).toBe(409);
    expect(error.message).toContain("/admin/orders/order_9/invoice");
    expect(cartService.retrieveWithTotals).not.toHaveBeenCalled();
  });

  it("rejects a draft order without items with 422", async () => {
    cart.items = [];

    const error = await service
      .generateDraftOrderProforma("dorder_1")
      .catch((e) => e);

    expect(error).toBeInstanceOf(DraftOrderProformaError);
    expect(error.status).toBe(422);
    expect(error.message).toBe("Draft order has no items");
  });

  it("rejects a draft order without billing and shipping address with 422", async () => {
    cart.billing_address = null;
    cart.shipping_address = null;

    const error = await service
      .generateDraftOrderProforma("dorder_1")
      .catch((e) => e);

    expect(error).toBeInstanceOf(DraftOrderProformaError);
    expect(error.status).toBe(422);
    expect(error.message).toBe(
      "Draft order has no billing or shipping address",
    );
  });
});
