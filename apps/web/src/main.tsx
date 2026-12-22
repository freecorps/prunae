import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { recoverModuleLoad } from "./lib/module-recovery";
import "./index.css";

window.addEventListener("vite:preloadError", (event) => {
  // Let Vite propagate the original rejection to React if navigation fails or is skipped.
  recoverModuleLoad(event.payload, import.meta.url, () => window.location.reload());
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
