// The two-tab merge of a note's diagnosis list (records/_note-merge.ts), with Node's own runner: `pnpm test`.
import test from "node:test";
import assert from "node:assert/strict";
import { mergeNotes, describeSection } from "../app/(app)/records/_note-merge.ts";

const dx = (code, role = "principal", certainty = "provisional", title = `T ${code}`) =>
  ({ code, title, uri: "u", release: "2026-01", role, certainty });
const form = (diagnoses) => ({
  sessionType: "individual", durationMinutes: 50, presentingConcerns: "", observations: "", assessment: "", plan: "",
  riskLevel: "none", riskNotes: "", diagnoses,
});
const merge = (base, mine, theirs, choices) => mergeNotes(form(base), form(mine), form(theirs), choices);

test("changed only in the other tab: taken", () => {
  const r = merge([], [], [dx("6B00")]);
  assert.deepEqual(r.merged.diagnoses, [dx("6B00")]);
  assert.deepEqual(r.fromTheirs, ["diagnoses"]);
});

test("changed only here: kept, including removing every code", () => {
  const r = merge([dx("6B00")], [], [dx("6B00")]);
  assert.deepEqual(r.merged.diagnoses, []);
  assert.deepEqual(r.keptMine, ["diagnoses"]);
});

test("the same change in both tabs is not a conflict, even if the titles differ", () => {
  const r = merge([], [dx("6B00", "principal", "confirmed", "old wording")], [dx("6B00", "principal", "confirmed", "new wording")]);
  assert.deepEqual([r.fromTheirs, r.keptMine, r.unresolved], [[], [], []]);
});

test("different changes ask the doctor, and the choice is applied to the whole list", () => {
  const base = [dx("6B00")];
  const mine = [dx("6B00", "principal", "confirmed")];
  const theirs = [dx("6B00"), dx("6B43", "secondary")];
  assert.deepEqual(merge(base, mine, theirs).unresolved, ["diagnoses"]);
  assert.deepEqual(merge(base, mine, theirs, { diagnoses: "theirs" }).merged.diagnoses, theirs);
  assert.deepEqual(merge(base, mine, theirs, { diagnoses: "mine" }).merged.diagnoses, mine);
});

test("each side is described in words", () => {
  const labels = { session: (v) => v, risk: (v) => v };
  assert.equal(describeSection(form([]), "diagnoses", labels), "(vazio)");
  assert.equal(
    describeSection(form([dx("6B00"), dx("6B43", "secondary", "confirmed")]), "diagnoses", labels),
    "6B00 T 6B00 (principal, provisório)\n6B43 T 6B43 (secundário, confirmado)",
  );
});
