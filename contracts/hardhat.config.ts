import "@nomicfoundation/hardhat-toolbox";
import path from "path";
import dotenv from "dotenv";

// One .env at the repo root, shared with agents/ and web/.
dotenv.config({ path: path.join(__dirname, "..", ".env") });
import { HardhatUserConfig, subtask } from "hardhat/config";
import { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } from "hardhat/builtin-tasks/task-names";

// Offline fallback: SOLC_LOCAL=1 compiles with the solc npm package instead of downloading.
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async (args: { solcVersion: string }, _hre, runSuper) => {
  if (process.env.SOLC_LOCAL === "1" && args.solcVersion === "0.8.24") {
    return {
      compilerPath: path.join(__dirname, "node_modules", "solc", "soljson.js"),
      isSolcJs: true,
      version: args.solcVersion,
      longVersion: "0.8.24+commit.e11b9ed9",
    };
  }
  return runSuper();
});

const key = process.env.HEDERA_EVM_PRIVATE_KEY;

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "shanghai",
      viaIR: true,
    },
  },
  networks: {
    // Hedera JSON-RPC relay (Hashio). Chain id 296 = testnet.
    hederaTestnet: {
      url: process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api",
      chainId: 296,
      accounts: key ? [key] : [],
    },
  },
  mocha: { timeout: 120_000 },
};

export default config;
