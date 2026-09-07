import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { Wallet } from "ethers";

const walletPath = new URL("../outputs/sepolia/wallet.json", import.meta.url);
const wallet = JSON.parse(readFileSync(walletPath, "utf8"));
for (const role of ["completion", "attacker"]) {
  if (!wallet[role]) {
    const account = Wallet.createRandom();
    wallet[role] = { address: account.address, privateKey: account.privateKey };
  }
}
writeFileSync(walletPath, JSON.stringify(wallet, null, 2) + "\n", { mode: 0o600 });
chmodSync(walletPath, 0o600);
console.log(JSON.stringify({
  deployer: wallet.address,
  completion: wallet.completion.address,
  attacker: wallet.attacker.address,
}));
