import { createRoot } from "react-dom/client";
import { CallsWorkspace } from "../../../app/app/calls/calls-workspace";
import { ChildModeGate } from "../../../app/app/child-mode/gate";
import { Library } from "../../../app/app/library/library";
import "../../../app/globals.css";
import "../../../app/app/calls/calls.css";
import "../../../app/app/child-mode/shell.css";
import "../../../app/app/library/library.css";

const session = document.body.dataset.session;
const container = document.getElementById("root");
if (!session || !container) throw new Error("Missing paired test mount");
const library = /^\/app\/library(?:\/([\w-]+))?$/.exec(location.pathname);

createRoot(container).render(
  <ChildModeGate sessionId={session} initialMode={null}>
    {location.pathname === "/app/calls" ? (
      <main className="calls-page">
        <CallsWorkspace sessionId={session} />
      </main>
    ) : library ? (
      <Library sessionId={session} chapterId={library[1]} />
    ) : null}
  </ChildModeGate>,
);
