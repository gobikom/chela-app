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
const token = takeToken();
const managed = isManagedWorkspace(location);
// Pointer or keyboard, so a mouse click never draws a focus ring on the chat log or a stale tab (#376).
installInputModality();

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {managed ? <ManagedApp token={token} /> : <App token={token} />}
  </React.StrictMode>,
);
