import { Logger } from "@nestjs/common";
import { lastValueFrom, of } from "rxjs";
import { PerformanceInterceptor } from "./performance.interceptor";

describe("PerformanceInterceptor", () => {
  it("logs the path without the query string: a search term can be a diagnosis or a patient's name", async () => {
    const log = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ method: "GET", url: "/v1/icd?q=esquizofrenia&all=false" }),
        getResponse: () => ({ setHeader: jest.fn() }),
      }),
    };
    await lastValueFrom(new PerformanceInterceptor().intercept(context as never, { handle: () => of(1) }));
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain("GET /v1/icd ");
    expect(line).not.toContain("esquizofrenia");
    log.mockRestore();
  });
});
