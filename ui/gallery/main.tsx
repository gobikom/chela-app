import React from "react";
import { createRoot } from "react-dom/client";
import { applyAppearance, readAppearance } from "../src/appearance";
import "../src/i18n";
import "../src/index.css";
import "./gallery.css";
import { Gallery } from "./Gallery";

// `#th=light|dark` picks the theme (the side-by-side view uses it). Nothing is read from the network and nothing is logged.
applyAppearance(readAppearance(location.hash));
createRoot(document.getElementById("root")!).render(<React.StrictMode><Gallery /></React.StrictMode>);
