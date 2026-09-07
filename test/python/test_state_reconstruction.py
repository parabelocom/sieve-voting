import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "rebuild-state-from-events.js"
ACTION = "0x" + "11" * 32


class StateReconstructionTests(unittest.TestCase):
    def test_unknown_resolution_precedes_assignment_and_reverted_logs_do_not_apply(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            txs = [
                {
                    "hash": "0xroute", "status": 1, "block_number": 1, "transaction_index": 0,
                    "timestamp": 100, "experiment_id": "H2_UNKNOWN", "kind": "routing", "label": "H2_UNKNOWN:route",
                },
                {
                    "hash": "0xrevert", "status": 0, "block_number": 2, "transaction_index": 0,
                    "timestamp": 110, "experiment_id": "H2_UNKNOWN", "kind": "execution", "label": "H2_UNKNOWN:execute",
                },
            ]
            events = [
                {
                    "tx_hash": "0xroute", "block": 1, "transaction_index": 0, "log_index": 0,
                    "event": "EvidenceResolutionChanged", "action_id": ACTION,
                    "decoded_fields": json.dumps({"unresolved": "true"}),
                },
                {
                    "tx_hash": "0xroute", "block": 1, "transaction_index": 0, "log_index": 1,
                    "event": "RouteAssigned", "action_id": ACTION, "proposal_id": "25001",
                    "decoded_fields": json.dumps({"severity": "0", "traces": json.dumps(["UNKNOWN_EVIDENCE", "UNKNOWN_EVIDENCE"])}),
                },
                {
                    "tx_hash": "0xrevert", "block": 2, "transaction_index": 0, "log_index": 0,
                    "event": "RouteConsumed", "action_id": ACTION,
                    "decoded_fields": json.dumps({"severity": "0"}),
                },
            ]
            (out / "transactions.json").write_text(json.dumps(txs), encoding="utf-8")
            (out / "events.json").write_text(json.dumps(events), encoding="utf-8")
            env = os.environ.copy()
            env["SIEVE_OUTPUT_DIR"] = str(out)
            subprocess.run(["node", str(SCRIPT)], cwd=ROOT, env=env, check=True, stdout=subprocess.DEVNULL)
            rows = json.loads((out / "state_transitions.json").read_text(encoding="utf-8"))
            after_route = next(row for row in rows if row["step"] == "after_route")
            after_revert = next(row for row in rows if row["step"] == "after_execute")
            self.assertTrue(after_route["unresolved_evidence"])
            self.assertEqual(after_route["trace_count"], 1)
            self.assertFalse(after_revert["consumed"])


if __name__ == "__main__":
    unittest.main()
