import { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import ProductAlertService from "../../../services/product-alert";
import { respondWithServiceError } from "./respond-with-error";

// GET /admin/product-alerts
// Lists variants with pending or notified back-in-stock subscriptions,
// with the count of each status.
export const GET = async (
  req: MedusaRequest,
  res: MedusaResponse,
): Promise<void> => {
  const productAlertService: ProductAlertService =
    req.scope.resolve("productAlertService");

  try {
    const variants =
      await productAlertService.listVariantsWithActiveSubscriptions();

    res.status(200).json({ variants, count: variants.length });
  } catch (error: any) {
    respondWithServiceError(res, error, "list variants");
  }
};
