import { MedusaError } from "@medusajs/utils";
import { respondWithServiceError } from "../respond-with-error";

const buildResponse = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

describe("respondWithServiceError", () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it("maps a not found error to 404 and keeps its message", () => {
    const res = buildResponse();

    respondWithServiceError(
      res,
      new MedusaError(MedusaError.Types.NOT_FOUND, "Subscription pas_x not found"),
      "notify subscriber",
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({
      type: "not_found",
      message: "Subscription pas_x not found",
    });
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("maps a not allowed error to 400 and keeps its message", () => {
    const res = buildResponse();

    respondWithServiceError(
      res,
      new MedusaError(MedusaError.Types.NOT_ALLOWED, "Variant is out of stock"),
      "notify subscriber",
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      type: "not_allowed",
      message: "Variant is out of stock",
    });
  });

  it("answers an unmapped error with 500 and a generic message, and logs the cause", () => {
    const res = buildResponse();
    const failure = new Error("connect ECONNREFUSED 10.0.0.5:5432");

    respondWithServiceError(res, failure, "delete subscription");

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      type: "unknown_error",
      message: "Internal server error",
    });
    expect(consoleError).toHaveBeenCalledWith(
      "[ProductAlerts Admin] delete subscription error:",
      failure,
    );
  });
});
