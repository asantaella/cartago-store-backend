import { GET } from "../route";

const buildRequest = (query: Record<string, unknown>, service: any) =>
  ({
    query,
    scope: { resolve: jest.fn().mockReturnValue(service) },
  }) as any;

const buildResponse = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe("GET /admin/product-alerts pagination params", () => {
  const run = async (query: Record<string, unknown>) => {
    const service = {
      listVariantsWithActiveSubscriptions: jest
        .fn()
        .mockResolvedValue({ variants: [], count: 42 }),
    };
    const res = buildResponse();

    await GET(buildRequest(query, service), res);

    return {
      args: service.listVariantsWithActiveSubscriptions.mock.calls[0][0],
      body: res.json.mock.calls[0][0],
    };
  };

  it("defaults to the first page of 20 when no params are given", async () => {
    const { args, body } = await run({});

    expect(args).toEqual({ limit: 20, offset: 0 });
    expect(body).toEqual({ variants: [], count: 42, limit: 20, offset: 0 });
  });

  it("passes valid limit and offset through", async () => {
    const { args } = await run({ limit: "10", offset: "30" });

    expect(args).toEqual({ limit: 10, offset: 30 });
  });

  it("caps the limit at 100", async () => {
    const { args } = await run({ limit: "500" });

    expect(args.limit).toBe(100);
  });

  it("raises a zero or negative limit to 1", async () => {
    expect((await run({ limit: "0" })).args.limit).toBe(1);
    expect((await run({ limit: "-3" })).args.limit).toBe(1);
  });

  it("falls back to defaults for non-numeric params", async () => {
    const { args } = await run({ limit: "abc", offset: "xyz" });

    expect(args).toEqual({ limit: 20, offset: 0 });
  });

  it("clamps a negative offset to 0", async () => {
    const { args } = await run({ offset: "-5" });

    expect(args.offset).toBe(0);
  });

  it("returns the total count from the service, not the page length", async () => {
    const { body } = await run({ limit: "1" });

    expect(body.count).toBe(42);
  });
});
