import { NotFoundException } from "@nestjs/common";
import { IcdController } from "./icd.controller";
import { icdEnabled } from "./icd.service";

describe("CID-11 release gate", () => {
  it("is off in a production build unless switched on, and on elsewhere unless switched off", () => {
    expect(icdEnabled({ NODE_ENV: "production" })).toBe(false);
    expect(icdEnabled({ NODE_ENV: "production", CID11_ENABLED: "true" })).toBe(true);
    expect(icdEnabled({ NODE_ENV: "development" })).toBe(true);
    expect(icdEnabled({ NODE_ENV: "development", CID11_ENABLED: "false" })).toBe(false);
  });

  it("tells the web app, and refuses to search while off", () => {
    const service = { enabled: false, search: jest.fn() };
    const controller = new IcdController(service as never);
    expect(controller.status()).toEqual({ enabled: false });
    expect(() => controller.search({ q: "ansiedade", all: false })).toThrow(NotFoundException);
    expect(service.search).not.toHaveBeenCalled();
  });
});
