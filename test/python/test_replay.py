import hashlib
import os
import random
import subprocess
import sys
import tempfile
import unittest
from itertools import product
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from beanstalk_replay import RouteComposer, SieveOut  # noqa: E402


class RouteComposerTests(unittest.TestCase):
    def setUp(self):
        self.c = RouteComposer()
        self.sevs = ["FAST", "STANDARD", "TREASURY", "SECURITY", "CONSTITUTIONAL", "UNKNOWN"]

    def test_pairwise_max_and_order_invariance(self):
        for a, b in product(self.sevs, self.sevs):
            xs = [SieveOut("a", "", a, ["A"]), SieveOut("b", "", b, ["B"])]
            r1 = self.c.compose(xs)
            r2 = self.c.compose(list(reversed(xs)))
            self.assertEqual(r1.final_route, r2.final_route)
            self.assertEqual(set(r1.final_traces), {"A", "B"})
            known = [s for s in (a, b) if s != "UNKNOWN"]
            expected = "UNKNOWN" if not known else max(known, key=lambda s: self.c.RANKS[s])
            self.assertEqual(r1.final_route, expected)

    def test_unknown_only_does_not_default_fast(self):
        out = self.c.compose([
            SieveOut("a", "", "UNKNOWN", ["UNKNOWN_EVIDENCE"]),
            SieveOut("b", "", "UNKNOWN", ["UNKNOWN_EVIDENCE"]),
        ])
        self.assertEqual(out.final_route, "UNKNOWN")
        self.assertIn("UNKNOWN_EVIDENCE", out.final_traces)

    def test_added_known_severity_never_lowers_route(self):
        known = ["FAST", "STANDARD", "TREASURY", "SECURITY", "CONSTITUTIONAL"]
        for a, b in product(known, known):
            before = self.c.compose([SieveOut("a", "", a, ["A"])])
            after = self.c.compose([SieveOut("a", "", a, ["A"]), SieveOut("b", "", b, ["B"])])
            self.assertGreaterEqual(self.c.RANKS[after.final_route], self.c.RANKS[before.final_route])

    def test_seeded_random_additions_never_lower_route(self):
        rng = random.Random(20260906)
        for _ in range(10_000):
            base = [rng.choice(self.sevs) for _ in range(rng.randint(1, 6))]
            added = rng.choice(self.sevs)
            before = self.c.compose([SieveOut(str(i), "", sev, [str(i)]) for i, sev in enumerate(base)])
            after_vals = base + [added]
            after = self.c.compose([SieveOut(str(i), "", sev, [str(i)]) for i, sev in enumerate(after_vals)])
            if before.final_route == "UNKNOWN" or added == "UNKNOWN":
                continue
            self.assertGreaterEqual(self.c.RANKS[after.final_route], self.c.RANKS[before.final_route])


class OfflineReplayTests(unittest.TestCase):
    def _run_and_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            temp_root = Path(tmp)
            out = temp_root / "outputs"
            env = os.environ.copy()
            env.pop("ETH_RPC_URL", None)
            env.pop("ETHERSCAN_API_KEY", None)
            env["SIEVE_OUTPUT_DIR"] = str(out)
            env["SIEVE_DATA_DIR"] = str(temp_root / "data")
            subprocess.run([sys.executable, str(ROOT / "beanstalk_replay.py")], cwd=ROOT, env=env, check=True, stdout=subprocess.DEVNULL)
            hashes = {}
            for path in sorted(out.iterdir()):
                if path.is_file():
                    hashes[path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
            return hashes

    def test_offline_replay_is_deterministic(self):
        self.assertEqual(self._run_and_hash(), self._run_and_hash())

    def test_offline_report_does_not_claim_chain_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            temp_root = Path(tmp)
            out = temp_root / "outputs"
            env = os.environ.copy()
            env.pop("ETH_RPC_URL", None)
            env.pop("ETHERSCAN_API_KEY", None)
            env["SIEVE_OUTPUT_DIR"] = str(out)
            env["SIEVE_DATA_DIR"] = str(temp_root / "data")
            subprocess.run([sys.executable, str(ROOT / "beanstalk_replay.py")], cwd=ROOT, env=env, check=True, stdout=subprocess.DEVNULL)
            section = (out / "paper_section.md").read_text(encoding="utf-8")
            self.assertNotIn("findings are chain-verified", section)
            self.assertIn("source reported", section)

    def test_replay_never_deletes_persistent_experiment_evidence(self):
        sentinel = ROOT / "outputs" / "sepolia" / ".replay-isolation-sentinel"
        sentinel.parent.mkdir(parents=True, exist_ok=True)
        sentinel.write_text("preserve", encoding="utf-8")
        try:
            self._run_and_hash()
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "preserve")
        finally:
            sentinel.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
