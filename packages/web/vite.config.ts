// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Builds the web view into `dist/`: the board app (React, from `app/`) plus a
 * verbatim copy of the no-build files in `public/` (sign-in, the admin area,
 * the approving and consent pages, `_headers`). The Worker serves `dist/`.
 *
 * The settings below keep the output inside the Content-Security-Policy of
 * `public/_headers` (script-src 'self', style-src 'self', img-src 'self', no
 * inline script or style): no module-preload polyfill, no asset inlined as a
 * `data:` address, no source maps.
 */
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = import.meta.dirname;

export default defineConfig({
  root: join(here, "app"),
  publicDir: join(here, "public"),
  plugins: [react()],
  build: {
    outDir: join(here, "dist"),
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    sourcemap: false,
  },
});
