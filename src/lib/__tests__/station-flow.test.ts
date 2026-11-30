import { readFileSync } from "node:fs";
import { transpileModule } from "typescript";
import { describe, expect, it } from "vitest";

function loadFunction(path: string, name: string, end: string) {
  const source = readFileSync(path, "utf8");
  const start = source.indexOf(`export function ${name}`);
  const snippet = source.slice(start, source.indexOf(end, start)).replace("export function", "function");
  const js = transpileModule(snippet, { compilerOptions: { target: 9 } }).outputText;
  return new Function("huidsDone", `${js}; return ${name};`)((s: any, i: any) => (s.itemHuids[i.id]?.length ?? 0) === i.pcs);
}

describe("staff tray rules", () => {
  const chips = loadFunction("src/routes/_authenticated/station/index.tsx", "trayChips", "function Stepper");
  it("offers sizes used in the lot first, then the two common trays, without repeats", () => {
    expect(chips([{ rows: 5, columns: 4 }, { rows: 6, columns: 3 }, { rows: 5, columns: 4 }])).toEqual([{ rows: 5, columns: 4 }, { rows: 6, columns: 3 }, { rows: 4, columns: 3 }]);
  });
  it("a fresh lot still gets 6x3 and 4x3", () => {
    expect(chips([])).toEqual([{ rows: 6, columns: 3 }, { rows: 4, columns: 3 }]);
  });
  const load = loadFunction("src/components/station/steps/LoadStep.tsx", "parseLoadCommand", "/* ---------------- LOAD");
  it("load box: empty Enter moves on, numbers toggle, ranges and 'all' fill", () => {
    expect(load("", 18)).toEqual({ kind: "next" });
    expect(load("7", 18)).toEqual({ kind: "toggle", n: 7 });
    expect(load("12-3", 18)).toEqual({ kind: "range", from: 3, to: 12 });
    expect(load("ALL", 18)).toEqual({ kind: "all" });
    expect(load("19", 18).kind).toBe("error");
    expect(load("x", 18).kind).toBe("error");
  });
  const done = loadFunction("src/routes/_authenticated/station/$sessionId.tsx", "doneMap", "function SessionScreen");
  it("weighing finishes independently of HUID assignment", () => {
    expect(done({ items: [{ id: "pair", pcs: 2, gross_weight: 10 }], itemHuids: {}, session: { status: "loaded" } })).toEqual({ load: true, weigh: true, huid: false, finish: false });
  });
  it("a pair needs two HUIDs", () => {
    expect(done({ items: [{ id: "pair", pcs: 2, gross_weight: null }], itemHuids: { pair: ["ABC123"] }, session: { status: "loaded" } }).huid).toBe(false);
    expect(done({ items: [{ id: "pair", pcs: 2, gross_weight: null }], itemHuids: { pair: ["ABC123", "DEF456"] }, session: { status: "loaded" } }).huid).toBe(true);
  });
});
describe("bot batch HUID guard", () => {
  const source = readFileSync("src/lib/batch.ts", "utf8");
  const snippet = source.slice(source.indexOf("export function huidProblems")).replace("export function", "function");
  const huidProblems = new Function(`${transpileModule(snippet, { compilerOptions: { target: 9 } }).outputText}; return huidProblems;`)();
  const row = (sequence: number, huids: string[], pcs = 1) => ({ sequence, huids, pcs, tray_code: "A", compartment_no: sequence });
  it("refuses the same HUID on every item", () => {
    expect(huidProblems([row(1, ["ABC123"]), row(2, ["ABC123"])])).toEqual(["#2 A-02: ABC123 is also on #1"]);
  });
  it("refuses a pair with one HUID and a tag with the same HUID twice", () => {
    expect(huidProblems([row(1, ["ABC123"], 2), row(2, ["DEF456", "DEF456"], 2)]).length).toBe(2);
  });
  it("passes distinct HUIDs", () => {
    expect(huidProblems([row(1, ["ABC123"]), row(2, ["DEF456", "GHI789"], 2)])).toEqual([]);
  });
});
