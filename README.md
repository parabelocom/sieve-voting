# Sieve Voting Experiment

Public experiment code, tests, fixtures, and recorded Ethereum Sepolia evidence for Sieve Voting.

## Author

Raúl Badillo — [ORCID 0009-0009-0208-8089](https://orcid.org/0009-0009-0208-8089)

## Contents

- `contracts/`: Solidity experiment contracts.
- `experiments/sepolia/`: deterministic Sepolia fixtures.
- `scripts/`: execution, recovery, reconstruction, and verification utilities.
- `beanstalk_replay.py`: deterministic historical counterfactual replay of the April 2022 Beanstalk governance exploit.
- `test/evm/`: Hardhat integration tests.
- `test/python/`: Python source and state-reconstruction tests.
- `outputs/sepolia-final/`: final recorded deployment, transactions, receipts, decoded events, state reconstruction, storage verification, and gas results.
- `CHECKSUMS.txt`: SHA-256 manifest for the published experiment files.

## Local verification

```bash
npm ci
npm run clean
npm run compile
npm test
```

The recorded network evidence is preserved as data. Local verification should write any newly generated files outside `outputs/sepolia-final/`.
