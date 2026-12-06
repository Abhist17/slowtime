import fs from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

// Server-side reads (SEPOLIA_RPC_URL for ENS, HEDERA_RPC_URL, HEDERA_MIRROR_URL) share the repo's root .env.
const rootEnv = path.resolve(process.cwd(), "..", ".env");
if (fs.existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const nextConfig: NextConfig = {
  cacheComponents: true,
  devIndicators: false,
  partialPrefetching: true,
  turbopack: {
    root: path.resolve(process.cwd()),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
