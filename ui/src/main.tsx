import "@fontsource/noto-sans-thai/400.css";
import "@fontsource/noto-sans-thai/600.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ManagedApp } from "./ManagedApp";
import { takeToken } from "./bridge/client";
import "./i18n";
import "./index.css";

// Read once, before StrictMode can run the effect twice: the hash is stripped on first read.
const token = takeToken();
const managed = location.pathname === "/" && ["?tasks=1", "?tasks=1&doc=2"].includes(location.search);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {managed ? <ManagedApp token={token} /> : <App token={token} />}
  </React.StrictMode>,
);
