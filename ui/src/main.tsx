import "@fontsource/noto-sans-thai/400.css";
import "@fontsource/noto-sans-thai/600.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { takeToken } from "./bridge/client";
import "./i18n";
import "./index.css";

// Read once, before StrictMode can run the effect twice: the hash is stripped on first read.
const token = takeToken();

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App token={token} />
  </React.StrictMode>,
);
