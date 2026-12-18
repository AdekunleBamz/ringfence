import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // Some Stellar packages still reference Node's `global`.
  define: { global: 'globalThis' },
  // Open the app on http://localhost:5173. Passkeys (WebAuthn) refuse raw IP addresses.
  server: { port: 5173, host: 'localhost', strictPort: true },
});
