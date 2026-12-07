import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import InvoicePdfGeneratorService, {
  DraftOrderProformaError,
} from "../../../../../../services/invoice-pdf-generator";

/**
 * Downloads the proforma PDF ("Factura proforma") of an open draft order.
 * No fiscal invoice number is assigned or reserved.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const id = req.params.id as string;

  try {
    const invoiceService = req.scope.resolve(
      "invoicePdfGeneratorService",
    ) as InvoicePdfGeneratorService;
    const pdf = await invoiceService.generateDraftOrderProforma(id);

    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${pdf.fileName}"`,
      "Content-Length": pdf.buffer.length,
    });
    res.end(pdf.buffer);
  } catch (error) {
    if (error instanceof DraftOrderProformaError) {
      return res.status(error.status).json({ message: error.message });
    }
    console.error("Error generating draft order proforma:", error);
    return res
      .status(500)
      .json({ message: "Failed to generate draft order proforma" });
  }
};
