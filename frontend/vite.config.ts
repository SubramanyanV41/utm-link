import tailwindcss from "@tailwindcss/vite";
import basicSsl from "@vitejs/plugin-basic-ssl";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  // BACKEND_URL and ALLOWED_HOSTS have no VITE_ prefix on purpose: only this
  // file uses them, and they are never included in the page.
  const env = loadEnv(mode, process.cwd(), "");
  const target = env.BACKEND_URL || "http://127.0.0.1:8000";

  // The page and the backend share one address, so other computers need only one
  // URL, there are no cross-origin rules to configure, and HTTPS covers both.
  const server = {
    proxy: {
      "/ws": { target, ws: true },
      "/auth": { target },
    },
    // Needed when the page is reached by a public name, such as a tunnel.
    allowedHosts: (env.ALLOWED_HOSTS || "")
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean),
  };

  // Browsers allow the microphone only on HTTPS or localhost. "npm run dev:lan" uses
  // a self-signed certificate, so that a second computer on the network can call.
  const lan = mode === "lan" ? [basicSsl()] : [];

  return { plugins: [react(), tailwindcss(), ...lan], server, preview: server };
});
