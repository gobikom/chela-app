import "@fontsource/noto-sans-thai/400.css";
import "@fontsource/noto-sans-thai/600.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ManagedApp } from "./ManagedApp";
import { installInputModality } from "./a11y/modality";
import { applyAppearance, readAppearance } from "./appearance";
import { takeToken } from "./bridge/client";
import { isManagedWorkspace } from "./workspace-route";
import "./i18n";
import "./index.css";

// Read both before rendering: the token reader removes the entire launch fragment.
applyAppearance(readAppearance(location.hash));
// Dev server only (#375): `#/gallery` shows every primitive. `import.meta.env.DEV` is the literal `false` in a build, so this branch,
// the dynamic import and the whole gallery chunk are dropped from the shipped bundle; users can never reach it.
const galleryRoute = import.meta.env.DEV && location.hash.startsWith("#/gallery");
const token = galleryRoute ? null : takeToken();
const managed = isManagedWorkspace(location);
// Pointer or keyboard, so a mouse click never draws a focus ring on the chat log or a stale tab (#376).
installInputModality();

const root = createRoot(document.getElementById("root")!);
if (galleryRoute) {
  void import("./gallery/Gallery").then(({ Gallery }) => root.render(<Gallery />));
} else {
  root.render(
    <React.StrictMode>
      {managed ? <ManagedApp token={token} /> : <App token={token} />}
    </React.StrictMode>,
  );
}
