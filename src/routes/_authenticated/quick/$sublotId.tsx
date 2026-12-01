import { createFileRoute } from "@tanstack/react-router";
import { QuickScreen } from "@/components/quick/QuickEntry";

export const Route = createFileRoute("/_authenticated/quick/$sublotId")({
  head: () => ({ meta: [{ title: "Quick entry — Tagging Line" }, { name: "description", content: "One row per tag: line, gross, less, narration, HUID." }] }),
  component: QuickRoute,
});

function QuickRoute() {
  const { sublotId } = Route.useParams();
  return <QuickScreen sublotId={sublotId} />;
}
