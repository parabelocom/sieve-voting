import hardhatEthers from "@nomicfoundation/hardhat-ethers";
import hardhatEthersChaiMatchers from "@nomicfoundation/hardhat-ethers-chai-matchers";
import hardhatMocha from "@nomicfoundation/hardhat-mocha";
import hardhatNetworkHelpers from "@nomicfoundation/hardhat-network-helpers";
import { defineConfig } from "hardhat/config";

const sepoliaUrl = process.env.SEPOLIA_RPC_URL || "http://127.0.0.1:8545";
const experimentKey = process.env.SEPOLIA_PRIVATE_KEY;

export default defineConfig({
  plugins: [hardhatMocha, hardhatEthers, hardhatEthersChaiMatchers, hardhatNetworkHelpers],
  solidity: {
    version: "0.8.24",
    npmFilesToBuild: [
      "@safe-global/safe-contracts/contracts/Safe.sol",
      "@safe-global/safe-contracts/contracts/proxies/SafeProxyFactory.sol"
    ],
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "paris",
      metadata: { bytecodeHash: "ipfs" }
    }
  },
  paths: {
    sources: ["./contracts/core", "./zodiac", "./experiments/sepolia"],
    tests: "./test/evm",
    // Compiler outputs are disposable. Keep them separate from outputs/, which
    // contains immutable research evidence and must not be a clean target.
    cache: "./.hardhat-cache",
    artifacts: "./.hardhat-artifacts"
  },
  networks: {
    sepolia: {
      type: "http",
      chainType: "l1",
      url: sepoliaUrl,
      chainId: 11155111,
      accounts: experimentKey ? [experimentKey] : []
    }
  }
});
