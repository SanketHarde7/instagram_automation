import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const webRoot = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: webRoot,
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/auth': 'http://127.0.0.1:3000',
      '/ai': 'http://127.0.0.1:3000',
      '/engine': 'http://127.0.0.1:3000',
      '/rules': 'http://127.0.0.1:3000',
      '/comments': 'http://127.0.0.1:3000',
      '/settings': 'http://127.0.0.1:3000',
      '/reels': 'http://127.0.0.1:3000',
      '/events': 'http://127.0.0.1:3000',
    },
  },
});
