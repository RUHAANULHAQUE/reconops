import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * Prevents Vite 6's /@vite/client from opening a WebSocket to port 24678 when
 * HMR/WS are disabled in middleware mode (which otherwise throws an unhandled
 * "WebSocket closed without opened." rejection behind HTTPS reverse proxies).
 */
function disableViteClientWs(): Plugin {
  return {
    name: 'disable-vite-client-ws',
    enforce: 'post',
    transform(code, id) {
      if (id.replace(/\\/g, '/').endsWith('vite/dist/client/client.mjs')) {
        return code.replace(
          'transport.connect(createHMRHandler(handleMessage));',
          '/* HMR WebSocket connection disabled */',
        );
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), disableViteClientWs()],
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
    hmr: false,
    ws: false,
  },
});
