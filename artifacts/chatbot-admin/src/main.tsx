import { createRoot } from "react-dom/client";
import { setBaseUrl } from "@workspace/api-client-react";
import App from "./App";
import "./index.css";

const apiBaseUrl = (import.meta as any).env?.VITE_API_BASE_URL;
if (apiBaseUrl) {
  setBaseUrl(apiBaseUrl);
}

// Purge any legacy client PII / plan / permission keys from localStorage
try {
  const keysToRemove: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (
      k &&
      (k.startsWith("ai_plan_requests_") ||
        k.startsWith("active_selected_plan_") ||
        k.startsWith("admin_company_pages_"))
    ) {
      keysToRemove.push(k);
    }
  }
  keysToRemove.forEach((k) => localStorage.removeItem(k));
} catch {}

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
