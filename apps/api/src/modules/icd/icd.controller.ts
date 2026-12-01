import { Controller, Get, NotFoundException, Query } from "@nestjs/common";
import { IcdSearchQuerySchema, IcdSearchQuery } from "@cap/types";
import { Roles } from "../../common/decorators/roles.decorator";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import { IcdService } from "./icd.service";

// The classification itself is public; the route is limited to who records diagnoses.
@Roles("admin", "doctor")
@Controller("icd")
export class IcdController {
  constructor(private readonly service: IcdService) {}

  /** Whether diagnoses can be recorded here (the release gate); the editor hides the picker when not. */
  @Get("status")
  status() {
    return { enabled: this.service.enabled };
  }

  @Get()
  search(@Query(new ZodValidationPipe(IcdSearchQuerySchema)) query: IcdSearchQuery) {
    if (!this.service.enabled) throw new NotFoundException("CID-11 não está ativo neste ambiente");
    return this.service.search(query.q, query.all);
  }
}
