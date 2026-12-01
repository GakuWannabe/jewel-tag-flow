/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({ db: {} }));
vi.mock("../offline", () => ({ enqueue: vi.fn(), onFlushed: vi.fn(), snapGet: vi.fn(), snapSet: vi.fn(), useSync: vi.fn() }));
const { huidEnter, lineKey, cleanWeight, applyQuickOp, linesPayload } = await import("../quick");
const { loadBatch } = await import("../batch");

describe("quick entry: HUID box", () => {
  const none = new Set<string>();
  it("a one-HUID product saves on the first Enter", () => {
    expect(huidEnter([1], [], "ab1234", none)).toEqual({ kind: "add", huids: ["AB1234"], save: true });
  });
  it("a pair waits for the second HUID, then saves", () => {
    expect(huidEnter([2], [], "AB1234", none)).toEqual({ kind: "add", huids: ["AB1234"], save: false });
    expect(huidEnter([2], ["AB1234"], "CD5678", none)).toEqual({ kind: "add", huids: ["AB1234", "CD5678"], save: true });
    expect(huidEnter([2], ["AB1234"], "", none).kind).toBe("error");
  });
  it("1-or-2 products: an empty Enter after one HUID saves", () => {
    expect(huidEnter([1, 2], ["AB1234"], "", none)).toEqual({ kind: "save" });
  });
  it("refuses bad, repeated and already-used HUIDs", () => {
    expect(huidEnter([1], [], "AB12", none).kind).toBe("error");
    expect(huidEnter([2], ["AB1234"], "ab1234", none).kind).toBe("error");
    expect(huidEnter([1], [], "AB1234", new Set(["AB1234"]))).toEqual({ kind: "error", message: "AB1234 is already on another row" });
    expect(huidEnter([1], [], "", none)).toEqual({ kind: "error", message: "Type the HUID" });
  });
});

describe("quick entry: keys and weights", () => {
  const k = (p: Partial<{ altKey: boolean; ctrlKey: boolean; metaKey: boolean; key: string; code: string }>) =>
    lineKey({ altKey: false, ctrlKey: false, metaKey: false, key: "", ...p });
  it("Alt+digit picks a line, nothing else does", () => {
    expect(k({ altKey: true, key: "2", code: "Digit2" })).toBe(2);
    expect(k({ altKey: true, key: "¡", code: "Digit1" })).toBe(1);   // Mac: Alt changes the character, not the code
    expect(k({ key: "2", code: "Digit2" })).toBeNull();
    expect(k({ altKey: true, ctrlKey: true, key: "2", code: "Digit2" })).toBeNull();
    expect(k({ altKey: true, key: "0", code: "Digit0" })).toBeNull();
  });
  it("weights: 3 decimals max, comma is a decimal point", () => {
    expect(cleanWeight("12,5")).toBe("12.5");
    expect(cleanWeight("12.3456")).toBeNull();
    expect(cleanWeight("abc")).toBeNull();
    expect(cleanWeight("")).toBe("");
  });
});

describe("quick entry: offline overlay", () => {
  const snap = { sublot: { id: "S", status: "issued", lot_no: "L1", branch_id: "B", branch_code: "W" }, lines: [], hasTotals: true, fetchedAt: 0,
    rows: [{ id: "r1", row_no: 1, line_no: 1, gross: 10, less: 0, narration: "", huids: ["AB1234"] }] };
  const op = (fn: string, args: Record<string, unknown>) => ({ id: "x", fn, args, label: "", sublotId: "S", createdAt: 0 });
  it("a queued new row shows at once, an edit keeps its row number, a delete hides it", () => {
    const added = applyQuickOp(snap, op("quick_save_item", { p_item: "r2", p_sublot: "S", p_line: 2, p_gross: 4, p_less: 0, p_narration: "PDT", p_huids: ["CD5678"] }));
    expect(added.rows.map((r) => [r.id, r.row_no, r.pending ?? false])).toEqual([["r1", 1, false], ["r2", null, true]]);
    const edited = applyQuickOp(snap, op("quick_save_item", { p_item: "r1", p_sublot: "S", p_line: 1, p_gross: 11, p_less: 0, p_narration: "", p_huids: ["AB1235"] }));
    expect(edited.rows[0]).toMatchObject({ row_no: 1, gross: 11, huids: ["AB1235"] });
    expect(applyQuickOp(snap, op("quick_delete_item", { p_item: "r1" })).rows).toEqual([]);
  });
  it("ops for another packet are ignored", () => {
    expect(applyQuickOp(snap, op("quick_save_item", { p_item: "z", p_sublot: "OTHER", p_line: 1, p_gross: 1, p_huids: ["ZZ0001"] }))).toBe(snap);
  });
});

describe("quick entry: manager's lines", () => {
  const line = { line_no: 1, product_type_id: "P", vendor_id: "", purity_id: "U", wastage_pct: "14", making_value: "350", making_type: "per_gram", narration: " ms fancy " };
  it("needs product and purity; blanks become 0 and narration is upper-cased", () => {
    expect(linesPayload([{ ...line, product_type_id: "" }])).toEqual({ ok: false, message: "Line 1: choose the product" });
    expect(linesPayload([{ ...line, purity_id: "" }])).toEqual({ ok: false, message: "Line 1: choose the purity" });
    const p = linesPayload([{ ...line, wastage_pct: "" }]);
    expect(p.ok && p.lines[0]).toMatchObject({ vendor_id: null, wastage_pct: 0, making_value: 350, narration: "MS FANCY" });
  });
});

describe("bot batch: quick rows carry their own line", () => {
  it("each row gets its line's product, vendor, purity and charges; tray rows keep the sublot's", async () => {
    const sublot = { product_types: { name: "RING" }, vendors: { code: "V01" }, purities: { purity_label: "916" }, melting: 91.6, wastage_pct: 10, making_value: 300, making_type: "per_gram",
      lots: { branches: { branch_name: "BZ" } } };
    const huid = (h: string) => [{ position: 1, removed_at: null, huid_pool: { huid: h } }];
    const items = [
      { sequence: 1, gross_weight: 10, less_weight: 0, pcs: 1, narration: "MS FANCY", compartment_no: 1, ic: "WMS", tray_sessions: null, item_huids: huid("AB1234"),
        quick_lines: { product_types: { name: "MANGALSUTRA" }, vendors: { code: "V12" }, purities: { purity_label: "916" }, melting: 91.66, wastage_pct: 14, making_value: 350, making_type: "per_gram" } },
      { sequence: 2, gross_weight: 4, less_weight: 0, pcs: 1, narration: "PDT", compartment_no: 2, ic: "WPD", tray_sessions: null, item_huids: huid("CD5678"),
        quick_lines: { product_types: { name: "PENDANT" }, vendors: { code: "V07" }, purities: { purity_label: "750" }, melting: 75, wastage_pct: 12, making_value: 9, making_type: "percentage" } },
      { sequence: 3, gross_weight: 5, less_weight: 0, pcs: 1, narration: "", compartment_no: 4, ic: "WRG", tray_sessions: { tray_label: "B" }, item_huids: huid("EF0001"), quick_lines: null },
    ];
    const chain = (data: unknown) => { const c: any = { select: () => c, eq: () => c, is: () => c, order: () => c, single: async () => ({ data, error: null }), then: (r: any) => r({ data }) }; return c; };
    const client = { from: (t: string) => chain(t === "sublots" ? sublot : items) };
    const { rows } = await loadBatch(client, "S");
    expect(rows.map((r) => [r.product_name, r.vendor_code, r.purity_label, r.melting, r.wastage_pct, r.making_value, r.making_type, r.tray_code])).toEqual([
      ["MANGALSUTRA", "V12", "916", 91.66, 14, 350, "per_gram", "Q"],
      ["PENDANT", "V07", "750", 75, 12, 9, "percentage", "Q"],
      ["RING", "V01", "916", 91.6, 10, 300, "per_gram", "B"],
    ]);
  });
});
