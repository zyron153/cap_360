import { Controller, Get, Query } from "@nestjs/common";
import { IcdSearchQuerySchema, IcdSearchQuery } from "@cap/types";
import { Roles } from "../../common/decorators/roles.decorator";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import { IcdService } from "./icd.service";

// The classification itself is public; the route is limited to who records diagnoses.
@Roles("admin", "doctor")
@Controller("icd")
export class IcdController {
  constructor(private readonly service: IcdService) {}

  @Get()
  search(@Query(new ZodValidationPipe(IcdSearchQuerySchema)) query: IcdSearchQuery) {
    return this.service.search(query.q, query.all);
  }
}
