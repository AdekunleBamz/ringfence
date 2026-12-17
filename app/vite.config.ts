import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // Some Stellar packages still reference Node's `global`.
  define: { global: 'globalThis' },
  server: { port: 5173, host: '127.0.0.1' },
});
