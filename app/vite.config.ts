import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

/**
 * Every VITE_ variable present at build time can end up in the public app,
 * read or not: Vite inlines `import.meta.env` as a whole object. So refuse to
 * build while anything that looks like a key is set. Fees go through the
 * oracle's relay, which keeps its key on the server.
 */
function refuseSecrets(mode: string) {
  // '.' is the app folder: Vite runs from there, locally and on Vercel (Root Directory: app).
  const env = loadEnv(mode, '.', 'VITE_');
  const secrets = Object.keys(env).filter((key) => /SECRET|PRIVATE|SEED|MNEMONIC/i.test(key) && env[key]);
  if (secrets.length > 0) {
    throw new Error(
      `${secrets.join(', ')} would be shipped inside the public app. Remove it from app/.env and your host's ` +
        'settings. For the fee payer, run npm run setup:fee-payer: it moves the key to the oracle.',
    );
  }
}

export default defineConfig(({ mode }) => {
  refuseSecrets(mode);
  return {
    plugins: [react()],
    // Some Stellar packages still reference Node's `global`.
    define: { global: 'globalThis' },
    // Open the app on http://localhost:5173. Passkeys (WebAuthn) refuse raw IP addresses.
    server: { port: 5173, host: 'localhost', strictPort: true },
  };
});
