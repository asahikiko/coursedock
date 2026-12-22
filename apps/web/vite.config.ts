import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Vite's dev server is a Node http server too, so without this a Library upload
// slower than Node's five-minute default is answered 408 by the proxy before it
// reaches the API. Keep in step with UPLOAD_TIMEOUTS in @coursedock/contracts and
// apps/server/src/util/http-server.ts (31 minutes).
const slowUploadBudget = { name: 'slow-upload-budget', configureServer(server: { httpServer: { requestTimeout: number } | null }) { if (server.httpServer) server.httpServer.requestTimeout = 31 * 60 * 1000; } };

export default defineConfig({
  plugins: [react(), tailwindcss(), slowUploadBudget],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: process.env.API_ORIGIN ?? 'http://127.0.0.1:3000', changeOrigin: false },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
});
