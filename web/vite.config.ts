import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // changeOrigin must stay false: the API's credential endpoints require Origin to match Host (same-origin check),
  // and Vite's string shorthand would rewrite Host to localhost:3000 while the browser sends Origin localhost:5173.
  server: { port: 5173, proxy: { '/api': { target: 'http://localhost:3000', changeOrigin: false } } },
});
