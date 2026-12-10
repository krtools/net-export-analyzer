import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';

/**
 * The content security policy of the built app. Its job is to make sure a capture, which
 * names every site the user visited, cannot leave the browser tab even if a bug or a
 * compromised dependency tried to send it somewhere.
 *
 *   default-src 'none'     nothing may be loaded or contacted unless listed below
 *   script-src 'self'      only the app's own script files: no inline script, no eval
 *   style-src ...          the app's stylesheet, plus inline styles (React and
 *                          elastic-input position things with style attributes)
 *   img-src data:          no image may be fetched from anywhere, so a URL cannot be
 *                          used to smuggle data out; fonts, media, frames and objects
 *                          fall under default-src and are refused too
 *   connect-src 'none'     no fetch, XMLHttpRequest, WebSocket, EventSource or beacon
 *   worker-src blob:       the capture worker, started from a blob so that it inherits
 *                          this policy (see src/web/client.ts)
 *   form-action 'none'     no form can post anywhere
 *   base-uri 'none'        relative URLs cannot be re-pointed at another site
 *
 * There is a "webrtc 'block'" directive in the specification, but Chromium does not
 * implement it and logs an error for it, so it is left out.
 *
 * It is delivered as a <meta> tag because GitHub Pages cannot send custom headers. A
 * policy cannot stop the page navigating away or a link being followed, and browser
 * extensions are outside it; README.md says what that leaves.
 *
 * Applied to the build only: the dev server needs inline scripts and a WebSocket for
 * hot reloading.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  'img-src data:',
  "connect-src 'none'",
  'worker-src blob:',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

function contentSecurityPolicy(): Plugin {
  return {
    name: 'content-security-policy',
    apply: 'build',
    transformIndexHtml: () => [
      {
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: CONTENT_SECURITY_POLICY },
        // Must come before any script or stylesheet so that it governs them.
        injectTo: 'head-prepend',
      },
    ],
  };
}

// PORT=8080 npm run preview   (or: npm run dev) picks the port. A port that is taken is an
// error rather than a silent move to the next one, so the URL is always the one asked for.
const envPort = Number(process.env.PORT);
const port = Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : undefined;

export default defineConfig({
  plugins: [react(), contentSecurityPolicy()],
  // Relative base so the built app works from any path, including file hosting in a subfolder.
  base: './',
  worker: { format: 'es' },
  // The worker is inlined into the main bundle (see src/web/client.ts), which makes it one large file.
  build: { chunkSizeWarningLimit: 900 },
  server: { port: port ?? 5199, strictPort: true },
  preview: { port: port ?? 4173, strictPort: true },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
