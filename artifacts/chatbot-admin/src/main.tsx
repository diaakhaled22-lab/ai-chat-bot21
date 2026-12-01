import { createRoot } from "react-dom/client";
import { setBaseUrl } from "@workspace/api-client-react";
import App from "./App";
import "./index.css";

const apiBaseUrl = (import.meta as any).env?.VITE_API_BASE_URL;
if (apiBaseUrl) {
  setBaseUrl(apiBaseUrl);
}

// Automatically recover from stale lazy-loaded JS chunks after a new deployment
window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  const key = "vite_chunk_reload_at";
  const lastReload = Number(sessionStorage.getItem(key) || "0");
  if (Date.now() - lastReload > 10_000) {
    sessionStorage.setItem(key, String(Date.now()));
    window.location.reload();
  }
});

createRoot(document.getElementById("root")!).render(<App />);
