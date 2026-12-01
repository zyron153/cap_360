import { Injectable } from "@nestjs/common";
import { Prisma } from "@cap/database";
import type { DiagnosisEntry, IcdSearchResult } from "@cap/types";
import { PrismaService } from "../../prisma/prisma.service";
import { acronymCode, codePrefix, rankResults, searchTerms } from "./icd-search";

const MAX_RESULTS = 20;

/** The release gate (design §2.1): WHO's Portuguese titles are Brazilian and a note copies the title it is recorded
 * with, so a production build records nothing until CID11_ENABLED=true. Elsewhere it is on unless switched off. */
export function icdEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.CID11_ENABLED === undefined || env.CID11_ENABLED === ""
    ? env.NODE_ENV !== "production"
    : env.CID11_ENABLED === "true";
}

@Injectable()
export class IcdService {
  constructor(private readonly prisma: PrismaService) {}

  get enabled(): boolean {
    return icdEnabled(process.env);
  }

  /** Text is searched in chapter 06 unless `all`; a typed code or a known acronym is found wherever it is. */
  async search(q: string, all: boolean): Promise<IcdSearchResult[]> {
    const terms = searchTerms(q);
    if (!terms.length) return [];
    const acronym = acronymCode(q);
    const code = codePrefix(q);
    const text: Prisma.IcdCodeWhereInput = {
      ...(all ? {} : { chapter: "06" }),
      AND: terms.map((variants) => ({ OR: variants.map((v) => ({ searchText: { contains: v } })) })),
    };
    // ponytail: ranks up to ~17k rows in memory; move to SQL ranking (pg_trgm) if search gets slow.
    const rows = await this.prisma.icdCode.findMany({
      where: { OR: [text, ...(acronym ? [{ code: acronym }] : []), ...(code ? [{ code: { startsWith: code } }] : [])] },
      select: { code: true, title: true, chapter: true, uri: true, release: true, isResidual: true },
    });
    return rankResults(q, rows)
      .slice(0, MAX_RESULTS)
      .map(({ code, title, chapter, uri, release }) => ({ code, title, chapter, uri, release }));
  }

  /** The stored copy a note takes of each code. Unknown codes are simply absent from the answer. */
  findByCodes(codes: string[]): Promise<Omit<DiagnosisEntry, "role" | "certainty">[]> {
    return this.prisma.icdCode.findMany({
      where: { code: { in: codes } },
      select: { code: true, title: true, uri: true, release: true },
    });
  }
}
