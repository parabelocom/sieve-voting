import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { Wallet } from "ethers";

const outputDir = new URL("../outputs/sepolia/", import.meta.url);
const walletPath = new URL("wallet.json", outputDir);
const envPath = new URL("../.env.sepolia", import.meta.url);
mkdirSync(outputDir, { recursive: true });

if (existsSync(walletPath)) {
  throw new Error("Refusing to overwrite the existing experiment wallet");
}

const wallet = Wallet.createRandom();
writeFileSync(walletPath, JSON.stringify({ address: wallet.address, privateKey: wallet.privateKey }, null, 2) + "\n", {
  mode: 0o600,
});
chmodSync(walletPath, 0o600);
writeFileSync(envPath,
  `SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com\nSEPOLIA_PRIVATE_KEY=${wallet.privateKey}\n`,
  { mode: 0o600 },
);
chmodSync(envPath, 0o600);
console.log(wallet.address);
