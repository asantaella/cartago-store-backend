import { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import ProductAlertService from "../../../../../services/product-alert";
import { respondWithServiceError } from "../../respond-with-error";

// DELETE /admin/product-alerts/subscriptions/:id
// Cancels a pending subscription (the row is kept as cancelled).
export const DELETE = async (
  req: MedusaRequest,
  res: MedusaResponse,
): Promise<void> => {
  const productAlertService: ProductAlertService =
    req.scope.resolve("productAlertService");

  try {
    const subscription = await productAlertService.cancelSubscription(
      req.params.id as string,
    );

    res.status(200).json({ id: subscription.id, deleted: true });
  } catch (error: any) {
    respondWithServiceError(res, error, "delete subscription");
  }
};
