// node --test packages/database/scripts/icd11.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { parseTabulation, toSql, normalize } from "./generate-icd11-migration.mjs";

const HEAD = "﻿Foundation URI\tLinearization URI\tCode\tBlockId\tTitleEN\tTitle\tClassKind\tDepthInKind\tIsResidual\tChapterNo";
const line = (code, title, kind, residual, chapter) =>
  ["f", `http://id.who.int/icd/release/11/mms/${code}`, code, "", `"- - En ${code}"`, `"${title}"`, kind, "1", residual, chapter].join("\t");
const TSV = [
  HEAD,
  line("", "Capítulo", "chapter", "False", "06"),
  line("6B00", "- - Transtorno d'ansiedade pós-parto", "category", "False", "06"),
  line("XA00", "Extensão", "category", "False", "X"),
  line("VA00", "Funcionalidade", "category", "False", "V"),
  line("SA00", "Medicina tradicional", "category", "False", "26"),
].join("\r\n") + "\r\n";

test("keeps only coded categories outside X, V and 26, with the dashes stripped", () => {
  const rows = parseTabulation(TSV);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "Transtorno d'ansiedade pós-parto");
  assert.equal(rows[0].titleEn, "En 6B00");
  assert.equal(rows[0].isResidual, false);
  assert.equal(rows[0].searchText, "transtorno d'ansiedade pos-parto en 6b00");
});

test("SQL replaces the table and escapes quotes", () => {
  const sql = toSql(parseTabulation(TSV), "2026-01");
  assert.match(sql, /DELETE FROM "icd_codes";/);
  assert.match(sql, /d''ansiedade/);
});

test("normalize drops accents and case", () => assert.equal(normalize("  Défice  de ATENÇÃO "), "defice de atencao"));
