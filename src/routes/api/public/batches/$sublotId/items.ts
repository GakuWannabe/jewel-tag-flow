import { createFileRoute } from "@tanstack/react-router";
import { cors, preflight } from "@/lib/cors.server";
import { botGuard, json } from "@/lib/bot-auth.server";
import { huidProblems, loadBatch } from "@/lib/batch";

export const Route = createFileRoute("/api/public/batches/$sublotId/items")({
  server: {
    handlers: {
      OPTIONS: preflight,
      GET: cors(async ({ request, params }) => {
        const g = await botGuard(request, "bot", params.sublotId);
        if (g instanceof Response) return g;
        try {
          const b = await loadBatch(g.admin, params.sublotId);
          if (!["sealed", "photography", "ready_to_export", "exported"].includes(b.sublot.status)) return json({ error: `Sublot is ${b.sublot.status}; it must be sealed` }, 409);
          const problems = huidProblems(b.rows);
          if (problems.length) return json({ error: "HUID check failed", problems }, 409);
          return json({ sublot_id: params.sublotId, lot_no: b.lot.lot_no, status: b.sublot.status, items: b.rows });
        } catch (e) {
          return json({ error: (e as Error).message }, 404);
        }
      }),
    },
  },
});
