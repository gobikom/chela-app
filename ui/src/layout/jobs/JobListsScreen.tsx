import { useEffect } from "react";
import { CreateView } from "./CreateView";
import { DetailView } from "./DetailView";
import { ListsView } from "./ListsView";
import { useJobLists } from "./provider";

export function JobListsScreen() {
  const { view, refresh } = useJobLists();
  // chela or the saved Safety may have changed since the window opened.
  useEffect(() => refresh(), [refresh]);
  if (view.kind === "create") return <CreateView />;
  if (view.kind === "detail") return <DetailView key={view.id} id={view.id} />;
  return <ListsView />;
}
