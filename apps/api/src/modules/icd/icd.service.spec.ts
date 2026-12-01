import { Test } from "@nestjs/testing";
import { IcdService } from "./icd.service";
import { normalize } from "./icd-search";
import { PrismaService } from "../../prisma/prisma.service";

const row = (code: string, title: string, chapter: string, isResidual = false) => ({
  code, title, chapter, isResidual, uri: `http://id.who.int/icd/release/11/mms/${code}`, release: "2026-01", searchText: normalize(title),
});

const ROWS = [
  row("6A05", "Transtorno de déficit de atenção e hiperatividade", "06"),
  row("6A0Y", "Outros transtornos do neurodesenvolvimento", "06", true),
  row("6B00", "Transtorno de ansiedade generalizada", "06"),
  row("7A00", "Insônia crônica", "07"),
  row("6A02", "Transtorno do espectro autista", "06"),
  row("6A60.3", "Transtorno bipolar tipo I, episódio atual depressivo leve", "06"),
  row("6A70", "Transtorno depressivo, episódio único", "06"),
  row("6A23", "Transtorno psicótico agudo e transitório", "06"),
  row("6A72", "Transtorno distímico", "06"),
  row("6B20", "Transtorno obsessivo-compulsivo", "06"),
  row("6B60.85", "Transtorno de sintoma neurológico dissociativo, com parkinsonismo", "06"),
];

type Row = (typeof ROWS)[number];
type Where = {
  AND?: Where[]; OR?: Where[]; chapter?: string;
  searchText?: { contains: string };
  code?: string | { startsWith?: string; in?: string[] };
};
/** Just enough of Prisma's `where` for the queries the service builds. */
function matches(r: Row, w: Where): boolean {
  if (w.AND && !w.AND.every((x) => matches(r, x))) return false;
  if (w.OR && !w.OR.some((x) => matches(r, x))) return false;
  if (w.chapter && r.chapter !== w.chapter) return false;
  if (w.searchText && !r.searchText.includes(w.searchText.contains)) return false;
  if (typeof w.code === "string" && r.code !== w.code) return false;
  if (typeof w.code === "object") {
    if (w.code.startsWith !== undefined && !r.code.startsWith(w.code.startsWith)) return false;
    if (w.code.in && !w.code.in.includes(r.code)) return false;
  }
  return true;
}

const prisma = { icdCode: { findMany: jest.fn(async ({ where }: { where: Where }) => ROWS.filter((r) => matches(r, where))) } };

describe("IcdService.search", () => {
  let service: IcdService;
  const codes = async (q: string, all = false) => (await service.search(q, all)).map((r) => r.code);

  beforeEach(async () => {
    const mod = await Test.createTestingModule({ providers: [IcdService, { provide: PrismaService, useValue: prisma }] }).compile();
    service = mod.get(IcdService);
    jest.clearAllMocks();
  });

  it("finds European Portuguese wording", async () => {
    expect(await codes("perturbação de défice")).toEqual(["6A05"]);
  });

  it("finds acronyms", async () => {
    expect(await codes("PHDA")).toEqual(["6A05"]);
  });

  it("limits text search to chapter 06 unless asked for all", async () => {
    expect(await codes("insonia")).toEqual([]);
    expect(await codes("insonia", true)).toEqual(["7A00"]);
  });

  it("finds a typed code in any chapter", async () => {
    expect(await codes("7a00")).toEqual(["7A00"]);
  });

  it("puts residual categories last", async () => {
    const found = await codes("transtorno");
    expect(found).toHaveLength(10);
    expect(found.at(-1)).toBe("6A0Y");
  });

  it("puts a title that starts with the query first", async () => {
    expect((await codes("transtorno de ansiedade"))[0]).toBe("6B00");
  });

  // The classification says "depressivo" and "autista"; people type the noun.
  it("finds a disorder by the everyday noun", async () => {
    expect(await codes("autismo")).toEqual(["6A02"]);
    expect(await codes("depressão")).toContain("6A70");
  });

  // Otherwise the bipolar subtypes (6A60.x) fill the list ahead of the depressive disorders (6A70+).
  it("puts categories before subcategories", async () => {
    expect(await codes("depressivo")).toEqual(["6A70", "6A60.3"]);
  });

  it("returns only what the screen needs", async () => {
    expect(Object.keys((await service.search("PHDA", false))[0]).sort()).toEqual(["chapter", "code", "release", "title", "uri"]);
  });

  // "perturbação" is feminine, "transtorno" masculine: the adjective after it differs too.
  it("finds feminine European wording against masculine titles", async () => {
    expect(await codes("perturbação depressiva")).toContain("6A70");
    expect(await codes("perturbação psicótica")).toEqual(["6A23"]);
    expect(await codes("perturbação distímica")).toEqual(["6A72"]);
    expect(await codes("perturbação obsessivo-compulsiva")).toEqual(["6B20"]);
  });

  // Cutting the ending (instead of swapping it) matched "insoni" inside "parkinsonismo".
  it("does not match inside an unrelated word", async () => {
    expect(await codes("insónia")).toEqual([]);
  });

  it("accepts the espetro spelling", async () => {
    expect(await codes("perturbação do espetro do autismo")).toEqual(["6A02"]);
  });

  it("returns nothing for spaced symbols either", async () => {
    for (const q of ["- -", ". .", "( )", "' '"]) expect(await codes(q)).toEqual([]);
    expect(prisma.icdCode.findMany).not.toHaveBeenCalled();
  });

  it("returns nothing for symbols only", async () => {
    expect(await codes("%%")).toEqual([]);
    expect(await codes("__")).toEqual([]);
    expect(prisma.icdCode.findMany).not.toHaveBeenCalled();
    expect(await codes("--")).toEqual([]);
  });
});
