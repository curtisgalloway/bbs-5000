// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Two projects: everything that runs in plain Node, and the board app's
    // components (packages/web/app), which need a DOM (jsdom) and JSX.
    projects: [
      {
        test: {
          name: "node",
          include: ["packages/*/test/**/*.test.ts", "scripts/setup/test/**/*.test.ts", "scripts/cloud-wake/test/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        plugins: [react()],
        test: {
          name: "board-app",
          include: ["packages/web/app/src/**/*.test.{ts,tsx}"],
          environment: "jsdom",
        },
      },
    ],
    // `npm run test:coverage` (F): v8 line and branch coverage of the unit
    // tests over every package's sources. A report, not a gate: no thresholds.
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts", "packages/web/public/**/*.js", "packages/web/app/src/**/*.{ts,tsx}"],
      exclude: ["**/*.d.ts", "**/*.test.{ts,tsx}"],
      reporter: ["text", "json-summary"],
      reportsDirectory: "coverage",
    },
  },
});
