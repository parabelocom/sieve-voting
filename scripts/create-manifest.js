import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import process from "node:process";

const root = process.cwd();
const outDir = join(root, process.env.SIEVE_OUTPUT_DIR || "outputs/sepolia");
mkdirSync(join(outDir, "raw"), { recursive: true });
const sha = (path) => createHash("sha256").update(readFileSync(join(root, path))).digest("hex");

function command(args) {
  try { return execFileSync(args[0], args.slice(1), { cwd: root, encoding: "utf8" }).trim(); }
  catch { return null; }
}

function walk(dir, acc = []) {
  for (const name of readdirSync(join(root, dir)).sort()) {
    const rel = join(dir, name);
    if (["node_modules", "artifacts", "cache", ".hardhat-artifacts", ".hardhat-cache", ".secrets", ".git", "outputs"].includes(name)) continue;
    const st = statSync(join(root, rel));
    if (st.isDirectory()) walk(rel, acc);
    else if (!rel.endsWith(".env.sepolia")) acc.push(rel);
  }
  return acc;
}

const sourceFiles = walk(".").sort();
const treeHash = createHash("sha256");
for (const file of sourceFiles) treeHash.update(`${file}\0${sha(file)}\n`);

const buildInfoName = readdirSync(join(root, ".hardhat-artifacts", "build-info"))
  .find((name) => name.endsWith(".json") && !name.endsWith(".output.json"));
const build = JSON.parse(readFileSync(join(root, ".hardhat-artifacts", "build-info", buildInfoName), "utf8"));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
const walletPath = join(root, ".secrets", "sepolia-next-experiment-wallet.json");
const wallet = process.env.SEPOLIA_DEPLOYER_ADDRESS
  ? { address: process.env.SEPOLIA_DEPLOYER_ADDRESS }
  : JSON.parse(readFileSync(walletPath, "utf8"));
const gitCommit = command(["git", "rev-parse", "HEAD"]);
const gitStatus = command(["git", "status", "--porcelain=v1"]);
const gitDiff = command(["git", "diff", "--binary", "HEAD"]);

const contractPaths = [
  "SieveVoting.sol",
  "zodiac/SieveVotingZodiacModule.sol",
  "experiments/sepolia/MockGovernor.sol",
  "experiments/sepolia/TestTarget.sol",
  "experiments/sepolia/MatchedBaselineModule.sol",
  "node_modules/@safe-global/safe-contracts/contracts/Safe.sol",
  "node_modules/@safe-global/safe-contracts/contracts/proxies/SafeProxyFactory.sol",
];

const manifest = {
  characterization: "experimental, unaudited Solidity integration sketches",
  utc_start_time: new Date().toISOString(),
  git: {
    present: gitCommit !== null,
    commit: gitCommit,
    status: gitCommit === null ? "NOT_A_GIT_REPOSITORY" : gitStatus,
    uncommitted_diff_sha256: gitDiff ? createHash("sha256").update(gitDiff).digest("hex") : null,
  },
  contract_source_sha256: Object.fromEntries(contractPaths.map((path) => [path, sha(path)])),
  build: {
    build_info_file: basename(buildInfoName),
    build_info_sha256: sha(join(".hardhat-artifacts", "build-info", buildInfoName)),
    solidity_compiler: build.solcLongVersion,
    optimizer_enabled: build.input.settings.optimizer.enabled,
    optimizer_runs: build.input.settings.optimizer.runs,
    evm_version: build.input.settings.evmVersion,
    hardhat_version: lock.packages["node_modules/hardhat"].version,
    foundry_version: null,
    node_version: process.version,
    npm_version: command(["npm", "--version"]),
    dependency_versions: Object.fromEntries(Object.entries(lock.packages[""]?.devDependencies ?? {})),
    zodiac_dependency: {
      package: "@gnosis-guild/zodiac-core",
      requested: lock.packages[""]?.devDependencies?.["@gnosis-guild/zodiac-core"],
      resolved: lock.packages["node_modules/@gnosis-guild/zodiac-core"].version,
      integrity: lock.packages["node_modules/@gnosis-guild/zodiac-core"].integrity,
    },
    safe_dependency: {
      package: "@safe-global/safe-contracts",
      requested: lock.packages[""]?.devDependencies?.["@safe-global/safe-contracts"],
      resolved: lock.packages["node_modules/@safe-global/safe-contracts"].version,
      integrity: lock.packages["node_modules/@safe-global/safe-contracts"].integrity,
    },
    npm_audit_known_vulnerabilities: 0,
  },
  chain: {
    name: "Ethereum Sepolia",
    chain_id: 11155111,
    deployer_public_address: wallet.address,
    rpc_provider_hostname: "ethereum-sepolia-rpc.publicnode.com",
  },
  source_tree: {
    algorithm: "sha256(path NUL sha256(file) LF, lexicographic paths)",
    excluded: ["node_modules", "artifacts", "cache", ".hardhat-artifacts", ".hardhat-cache", ".secrets", ".git", "outputs", ".env.sepolia"],
    file_count: sourceFiles.length,
    checksum: treeHash.digest("hex"),
  },
  testnet_configuration: { TESTNET_ONLY_CONFIGURATION: true },
  secrets_stored_in_manifest: false,
};

writeFileSync(join(outDir, "EXPERIMENT_MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(join(outDir, "EXPERIMENT_MANIFEST.json"));
