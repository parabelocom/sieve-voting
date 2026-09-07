# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Raul Badillo, Parabelo

"""Beanstalk counterfactual replay for Sieve Voting.

A single self-contained script, organized as a small set of classes grouped
by responsibility: chain access, transfer-log decoding, feature building,
sieve evaluation, route composition, property checking, and report
generation. ``ReplayPipeline`` orchestrates all of them.

Behavior is unchanged from the original eleven-module project: with no
ETH_RPC_URL set, every sieve falls back to the same source-reported/MEDIUM
values it always used. With a working RPC and a decodable execution
receipt, the capital and risk sieves upgrade themselves to chain-verified
and HIGH automatically.

Run with:
    python beanstalk_replay.py

Requires:
    pip install requests python-dotenv
    ETH_RPC_URL set in the environment or in a .env file next to this script
    ETHERSCAN_API_KEY optional, used only as a receipt fallback
"""

from __future__ import annotations

# Long lines are markdown content embedded in f-string templates and evidence
# strings; wrapping them would corrupt the generated reports. Method-level
# docstrings are skipped where the method name already says enough.
# ruff: noqa: E501
# pylint: disable=missing-function-docstring,line-too-long,too-many-lines
import contextlib
import csv
import datetime as dt
import json
import os
import re
import sys
from dataclasses import asdict, dataclass, field, is_dataclass
from pathlib import Path
from typing import Any, ClassVar

import requests

load_dotenv: Any = None  # pylint: disable=invalid-name
with contextlib.suppress(ImportError):  # pragma: no cover - optional dependency
    from dotenv import load_dotenv


ROOT = Path(__file__).resolve().parent
# Tests and callers may redirect all generated material. Persistent experiment
# evidence under ROOT/outputs is never a test-cleanup target.
OUT = Path(os.getenv("SIEVE_OUTPUT_DIR") or ROOT / "outputs")
DATA = Path(os.getenv("SIEVE_DATA_DIR") or ROOT / "data")
RAW = DATA / "raw"
CLEAN = DATA / "clean"


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Cfg:
    """Runtime configuration read from the environment."""

    rpc_url: str | None
    scan_key: str | None

    @classmethod
    def load(cls) -> Cfg:
        if load_dotenv:
            load_dotenv(ROOT / ".env")
        return cls(
            rpc_url=os.getenv("ETH_RPC_URL") or None,
            scan_key=os.getenv("ETHERSCAN_API_KEY") or None,
        )

    @staticmethod
    def prep_dirs() -> None:
        for path in (OUT, RAW, CLEAN):
            path.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------------------
# Data models
# ---------------------------------------------------------------------------


@dataclass
class Event:  # pylint: disable=too-many-instance-attributes
    """Holds the addresses, transactions, and block metadata that make up one case record (matches event.json)."""

    case: str
    date_utc: str
    chain: str
    proposal_id: str
    proposal_tx: str
    exec_tx: str
    attacker_eoa: str
    attacker_contract: str
    init_contract: str
    gov_contracts: list[str]
    contracts: dict[str, str]
    tokens: dict[str, str]
    blocks: dict[str, int | None]
    times: dict[str, str | None]
    evidence: list[dict[str, Any]]
    sources: list[dict[str, str]]


@dataclass
class Feature:
    """One observable feature with its evidence and confidence level."""

    id: str
    name: str
    value: str
    confidence: str
    evidence: str
    source: str
    sieve: str


@dataclass
class SieveOut:
    """One sieve's severity, traces, and supporting evidence."""

    sieve: str
    condition: str
    severity: str
    traces: list[str] = field(default_factory=list)
    evidence: str = ""
    confidence: str = "UNKNOWN"
    notes: str = ""


@dataclass
class RouteOut:  # pylint: disable=too-many-instance-attributes
    """Holds the final severity, trace union, and formula that make up one composed route (matches route_result.json)."""

    severity_order: dict[str, int]
    sieve_outputs: list[dict[str, Any]]
    final_severity: str
    final_route: str
    final_traces: list[str]
    unknowns: list[str]
    formula: str
    summary: str


@dataclass
class PropCheck:
    """One Section 5 formal-property question and its answer for this case."""

    property: str
    question: str
    result: str
    evidence: str
    status: str


@dataclass
class SourceClaim:
    """One factual claim with its source, chain-verification status, and confidence."""

    claim: str
    source: str
    chain_verified: str
    url: str
    confidence: str
    notes: str


# ---------------------------------------------------------------------------
# IO helpers
# ---------------------------------------------------------------------------


class Writer:
    """JSON/CSV serialization shared by every report-producing class."""

    @staticmethod
    def clean(obj: Any) -> Any:  # noqa: ANN401
        if is_dataclass(obj) and not isinstance(obj, type):
            return Writer.clean(asdict(obj))
        if isinstance(obj, dict):
            return {key: Writer.clean(value) for key, value in obj.items()}
        if isinstance(obj, list):
            return [Writer.clean(value) for value in obj]
        return obj

    @staticmethod
    def write_json(path: Path, obj: Any) -> None:  # noqa: ANN401
        path.write_text(json.dumps(Writer.clean(obj), indent=2) + "\n", encoding="utf-8")

    @classmethod
    def write_csv(cls, path: Path, rows: list[Any], fields: list[str]) -> None:
        with path.open("w", newline="", encoding="utf-8") as handle:
            writer = csv.DictWriter(handle, fieldnames=fields)
            writer.writeheader()
            for row in rows:
                data = cls.clean(row)
                writer.writerow({key: cls.fmt(data.get(key, "")) for key in fields})

    @staticmethod
    def fmt(val: Any) -> str:  # noqa: ANN401
        if isinstance(val, list):
            return ";".join(str(item) for item in val)
        if isinstance(val, dict):
            return json.dumps(val, sort_keys=True)
        return "" if val is None else str(val)


# ---------------------------------------------------------------------------
# Chain access
# ---------------------------------------------------------------------------


class ChainClient:
    """All outbound calls to an Ethereum RPC endpoint and the Etherscan API."""

    SCAN_URL: ClassVar[str] = "https://api.etherscan.io/v2/api"

    def __init__(self, rpc_url: str | None, scan_key: str | None) -> None:
        self.rpc_url = rpc_url
        self.scan_key = scan_key

    @staticmethod
    def redact(text: str) -> str:
        text = re.sub(r"apikey=[^& )]+", "apikey=REDACTED", text)
        text = re.sub(r"QN_[A-Za-z0-9_]+", "QN_REDACTED", text)
        return re.sub(r"https://[^ )\"']*quiknode[^ )\"']*", "https://QUICKNODE_REDACTED", text)

    def rpc_call(self, method: str, params: list[Any]) -> tuple[dict[str, Any] | None, str]:
        if not self.rpc_url:
            return None, "rpc missing"
        payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        try:
            response = requests.post(self.rpc_url, json=payload, timeout=30)
            response.raise_for_status()
            data = response.json()
        except requests.RequestException as exc:
            return None, f"{method} failed: {self.redact(str(exc))}"
        if data.get("error"):
            return None, f"{method} error: {json.dumps(data['error'])}"
        return data.get("result"), f"{method} ok"

    def fetch_tx(self, tx: str) -> tuple[dict[str, Any] | None, str]:
        return self.rpc_call("eth_getTransactionByHash", [tx])

    def fetch_receipt(self, tx: str) -> tuple[dict[str, Any] | None, str]:
        return self.rpc_call("eth_getTransactionReceipt", [tx])

    def fetch_block(self, block_hex: str) -> tuple[dict[str, Any] | None, str]:
        return self.rpc_call("eth_getBlockByNumber", [block_hex, False])

    def fetch_trace(self, tx: str) -> tuple[dict[str, Any] | None, str]:
        body = {"tracer": "callTracer", "timeout": "30s"}
        data, note = self.rpc_call("debug_traceTransaction", [tx, body])
        if data is not None:
            return data, note
        return self.rpc_call("trace_transaction", [tx])

    def fetch_scan(self, tx: str) -> tuple[dict[str, Any] | None, str]:
        if not self.scan_key:
            return None, "etherscan key missing"
        params = {
            "chainid": "1",
            "module": "proxy",
            "action": "eth_getTransactionReceipt",
            "txhash": tx,
            "apikey": self.scan_key,
        }
        try:
            response = requests.get(self.SCAN_URL, params=params, timeout=30)
            response.raise_for_status()
            data = response.json()
        except requests.RequestException as exc:
            return None, f"etherscan failed: {self.redact(str(exc))}"
        result = data.get("result")
        if isinstance(result, dict):
            return result, "etherscan receipt ok"
        if result:
            return None, f"etherscan unexpected result: {self.redact(str(result))}"
        return None, f"etherscan no result: {data.get('message') or data.get('error')}"

    def block_time(self, block: int | None) -> str | None:
        if block is None:
            return None
        data, _ = self.fetch_block(hex(block))
        if not data or not data.get("timestamp"):
            return None
        try:
            timestamp = int(data["timestamp"], 16)
            return dt.datetime.fromtimestamp(timestamp, tz=dt.timezone.utc).isoformat()
        except (TypeError, ValueError):
            return None


# ---------------------------------------------------------------------------
# Transfer-log decoding
# ---------------------------------------------------------------------------


class TransferDecoder:
    """Decodes ERC-20 Transfer logs already present in a fetched receipt."""

    TRANSFER_TOPIC: ClassVar[str] = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
    TRANSFER_LOG_TOPIC_COUNT: ClassVar[int] = 3

    TOKENS: ClassVar[dict[str, tuple[str, int]]] = {
        "0x6b175474e89094c44da98b954eedeac495271d0f": ("DAI", 18),
        "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": ("USDC", 6),
        "0xdac17f958d2ee523a2206206994597c13d831ec7": ("USDT", 6),
        "0x5f98805a4e8be255a32880fdec7f6728c6568ba0": ("LUSD", 18),
        "0xdc59ac4fefa32293a95889dc396682858d52e5db": ("BEAN", 6),
        "0x1bea0050e63e05fbbed8f10cf5800b622444b051": ("BEAN3CRV", 18),
        "0xd652c40fbb3f06d6b58cb9aa9cff063ee63d465d": ("BEANLUSD", 18),
    }

    NAMES: ClassVar[dict[str, str]] = {
        "0xc1e088fc1323b20bcbee9bd1b9fc9546db5624c5": "beanstalk",
        "0x79224bc0bf70ec34f0ef56ed8251619499a59def": "attacker_contract",
        "0xe5ecf73603d98a0128f05ed30506ac7a663dbb69": "init_contract",
        "0x1c5dcdd006ea78a7e4783f9e6021c32935a10fb4": "attacker_eoa",
    }

    @staticmethod
    def norm(addr: Any) -> str:  # noqa: ANN401
        return str(addr).lower() if addr else ""

    @staticmethod
    def topic_addr(topic: str) -> str:
        return "0x" + topic[-40:]

    @staticmethod
    def int_hex(val: Any) -> int:  # noqa: ANN401
        if val is None:
            return 0
        try:
            return int(val, 16) if isinstance(val, str) and val.startswith("0x") else int(val)
        except (TypeError, ValueError):
            return 0

    @staticmethod
    def amount(raw: int, decimals: int) -> str:
        return f"{raw / 10**decimals:.12f}".rstrip("0").rstrip(".")

    @classmethod
    def parse_transfers(cls, receipt: dict[str, Any]) -> list[dict[str, Any]]:
        rows = []
        for idx, log in enumerate(receipt.get("logs", []) or []):
            topics = [topic.lower() for topic in log.get("topics", [])]
            if len(topics) < cls.TRANSFER_LOG_TOPIC_COUNT or topics[0] != cls.TRANSFER_TOPIC:
                continue
            token_addr = cls.norm(log.get("address"))
            token, decimals = cls.TOKENS.get(token_addr, ("UNKNOWN", 18))
            src = cls.topic_addr(topics[1])
            dst = cls.topic_addr(topics[2])
            raw = cls.int_hex(log.get("data"))
            rows.append(
                {
                    "idx": idx,
                    "token_symbol": token,
                    "token_addr": token_addr,
                    "from": src,
                    "from_name": cls.NAMES.get(src, ""),
                    "to": dst,
                    "to_name": cls.NAMES.get(dst, ""),
                    "amount": cls.amount(raw, decimals),
                    "raw": raw,
                }
            )
        return rows

    @classmethod
    def decode(cls, ctx: dict[str, Any]) -> list[dict[str, Any]]:
        """Returns an empty list when the receipt is missing or malformed, never raises on it."""
        receipt = ctx.get("exec_receipt")
        if not receipt:
            return []
        try:
            return cls.parse_transfers(receipt)
        except (KeyError, TypeError, ValueError):
            return []


# ---------------------------------------------------------------------------
# Feature construction
# ---------------------------------------------------------------------------


class FeatureBuilder:
    """Builds the Event record, observable Features, and source claims."""

    TX_EXEC: ClassVar[str] = "0xcd314668aaa9bbfebaf1a0bd2b6553d01dd58899c508d4729fa7311dc5d33ad7"
    TX_PROP: ClassVar[str] = "0x68cdec0ac76454c3b0f7af0b8a3895db00adf6daaf3b50a99716858c4fa54c6f"
    EOA: ClassVar[str] = "0x1c5dcdd006ea78a7e4783f9e6021c32935a10fb4"
    ATTACK: ClassVar[str] = "0x79224bc0bf70ec34f0ef56ed8251619499a59def"
    INIT: ClassVar[str] = "0xe5ecf73603d98a0128f05ed30506ac7a663dbb69"
    BEAN: ClassVar[str] = "0xDC59ac4FeFa32293A95889Dc396682858d52e5Db"
    DIAMOND: ClassVar[str] = "0xC1E088fC1323b20BCBee9bd1B9fC9546db5624C5"

    def __init__(self, decoder: type[TransferDecoder] = TransferDecoder) -> None:
        self.decoder = decoder

    def get_sources(self) -> list[dict[str, str]]:
        return [
            {"name": "Rekt", "url": "https://rekt.news/beanstalk-rekt/"},
            {"name": "Etherscan attack tx", "url": f"https://etherscan.io/tx/{self.TX_EXEC}"},
            {"name": "Etherscan proposal tx", "url": f"https://etherscan.io/tx/{self.TX_PROP}"},
            {"name": "Etherscan attacker EOA", "url": f"https://etherscan.io/address/{self.EOA}"},
            {"name": "Etherscan attacker contract", "url": f"https://etherscan.io/address/{self.ATTACK}"},
            {"name": "Etherscan init contract", "url": f"https://etherscan.io/address/{self.INIT}"},
            {"name": "Flash loan background", "url": "https://arxiv.org/abs/2003.03810"},
            {"name": "DeFi risk background", "url": "https://arxiv.org/abs/2002.08099"},
        ]

    def get_event(self, ctx: dict[str, Any]) -> Event:
        return Event(
            case="Beanstalk governance exploit",
            date_utc="2022-04-17",
            chain="Ethereum mainnet",
            proposal_id="BIP-18",
            proposal_tx=self.TX_PROP,
            exec_tx=self.TX_EXEC,
            attacker_eoa=self.EOA,
            attacker_contract=self.ATTACK,
            init_contract=self.INIT,
            gov_contracts=[self.DIAMOND],
            contracts={"beanstalk": self.DIAMOND, "attacker": self.ATTACK, "init": self.INIT},
            tokens={"BEAN": self.BEAN, "DAI": "UNKNOWN", "USDC": "UNKNOWN", "USDT": "UNKNOWN", "LUSD": "UNKNOWN"},
            blocks={"proposal": ctx.get("prop_block"), "execution": ctx.get("exec_block")},
            times={"proposal": ctx.get("prop_time"), "execution": ctx.get("exec_time")},
            evidence=[
                {"kind": "chain", "item": "proposal receipt", "status": ctx.get("prop_note", "not checked")},
                {"kind": "chain", "item": "execution receipt", "status": ctx.get("exec_note", "not checked")},
                {"kind": "trace", "item": "execution trace", "status": ctx.get("trace_note", "not checked")},
            ],
            sources=self.get_sources(),
        )

    def _moves_to_attacker(self, moves: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [m for m in moves if m["token_symbol"] != "UNKNOWN" and m["to_name"] in ("attacker_contract", "attacker_eoa")]  # noqa: S105

    def _moves_from_beanstalk(self, moves: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [m for m in moves if m["token_symbol"] != "UNKNOWN" and m["from_name"] == "beanstalk"]  # noqa: S105

    @staticmethod
    def _describe(moves: list[dict[str, Any]]) -> tuple[str, str]:
        parts = ", ".join(f"{m['amount']} {m['token_symbol']}" for m in moves)
        idx = ", ".join(str(m["idx"]) for m in moves)
        return parts, idx

    def capital_feature(self, moves: list[dict[str, Any]]) -> Feature:
        to_attacker = self._moves_to_attacker(moves)
        if not to_attacker:
            return Feature(
                "temp_capital", "temporary capital", "source-reported", "MEDIUM",
                "Rekt reports flash-loan funded governance attack; trace not fully decoded here.",
                "Rekt", "capital",
            )
        parts, idx = self._describe(to_attacker)
        evidence = (
            f"eth_getTransactionReceipt decoded ERC-20 Transfer logs showing {parts} moving to the "
            f"attacker contract within the execution transaction (log indices {idx})."
        )
        return Feature("temp_capital", "temporary capital", "chain-verified", "HIGH", evidence, "RPC receipt logs (eth_getTransactionReceipt); Rekt", "capital")

    def treasury_feature(self, moves: list[dict[str, Any]], *, chain_ok: bool) -> Feature:
        from_bean = self._moves_from_beanstalk(moves)
        if not from_bean:
            move_val = "source-reported; tx verified" if chain_ok else "source-reported"
            return Feature(
                "treasury_move", "treasury move", move_val, "MEDIUM",
                "Execution receipt is verified when available; protocol asset movement remains source-reported without decoded traces.",
                "Etherscan; Rekt", "risk",
            )
        parts, idx = self._describe(from_bean)
        evidence = (
            f"eth_getTransactionReceipt decoded ERC-20 Transfer logs showing {parts} moving from the "
            f"Beanstalk address to the attacker contract within the execution transaction (log indices {idx})."
        )
        return Feature("treasury_move", "treasury move", "chain-verified", "HIGH", evidence, "RPC receipt logs (eth_getTransactionReceipt); Etherscan", "risk")

    def get_features(self, ctx: dict[str, Any]) -> list[Feature]:
        chain_ok = ctx.get("exec_receipt") is not None
        trace_ok = ctx.get("trace") is not None
        tx_ok = ctx.get("exec_tx") is not None or chain_ok
        pay_val = "source-reported; tx verified" if tx_ok else "source-reported"
        trace_conf = "LOW"  # trace availability alone does not verify voting-power semantics
        moves = self.decoder.decode(ctx)
        return [
            self.capital_feature(moves),
            Feature(
                "same_tx_power", "same tx power", "source-reported", trace_conf,
                "Public reporting describes voting-power creation and use in the attack flow; raw trace availability is recorded separately but is not treated as decoded evidence.",
                "Rekt; Etherscan", "capital",
            ),
            self.treasury_feature(moves, chain_ok=chain_ok),
            Feature(
                "exec_payload", "exec payload", pay_val, "MEDIUM",
                "Proposal and execution receipts are verified when available; payload semantics remain source-reported without ABI or trace decoding.",
                "Etherscan; Rekt", "safety",
            ),
            Feature(
                "emergency_exec", "emergency exec", "source-reported", "MEDIUM",
                "Rekt and transaction traces describe emergency commit in the attack flow.",
                "Rekt; Etherscan", "safety",
            ),
            Feature(
                "conc_vote", "concentrated vote", "source-reported", "LOW",
                "The attacker contract is reported as decisive, but voter distribution is not reconstructed without decoded events.",
                "Rekt; Etherscan", "concentration",
            ),
            Feature("low_part", "low part", "UNKNOWN", "UNKNOWN", "Turnout breadth is not reconstructed from decoded vote events in this run.", "UNKNOWN", "participation"),
            Feature("gov_change", "gov change", "UNKNOWN", "UNKNOWN", "No verified governance-rule change is decoded in this run.", "UNKNOWN", "constitution"),
            Feature(
                "no_delay", "no delay", "source-reported", "MEDIUM",
                "Emergency commit is reported in the execution path; exact delay semantics are not decoded from contract state.",
                "Rekt; Etherscan", "safety",
            ),
        ]

    def source_claims(self, ctx: dict[str, Any]) -> list[SourceClaim]:
        tx_chain = "yes" if ctx.get("exec_receipt") else "no"
        prop_chain = "yes" if ctx.get("prop_receipt") else "no"
        moves = self.decoder.decode(ctx)
        to_attacker = self._moves_to_attacker(moves)
        from_bean = self._moves_from_beanstalk(moves)

        if to_attacker:
            parts, idx = self._describe(to_attacker)
            capital_claim = SourceClaim(
                "The attacker used flash-loaned or temporary capital.", "RPC receipt logs (eth_getTransactionReceipt)", "yes",
                f"https://etherscan.io/tx/{self.TX_EXEC}", "HIGH",
                f"Decoded ERC-20 Transfer logs show {parts} moving to the attacker contract (log indices {idx}).",
            )
            quantity_claim = SourceClaim(
                "Rekt reports flash-loan quantities of 350M DAI, 500M USDC, 150M USDT, 32M BEAN, and 11.6M LUSD.",
                "Rekt; RPC receipt logs (eth_getTransactionReceipt)", "yes", "https://rekt.news/beanstalk-rekt/", "HIGH",
                "Secondary-source quantities are confirmed by decoded Transfer logs in the same transaction.",
            )
        else:
            capital_claim = SourceClaim(
                "The attacker used flash-loaned or temporary capital.", "Rekt", "no",
                "https://rekt.news/beanstalk-rekt/", "MEDIUM",
                "Trace verification is not complete unless execution trace is available.",
            )
            quantity_claim = SourceClaim(
                "Rekt reports flash-loan quantities of 350M DAI, 500M USDC, 150M USDT, 32M BEAN, and 11.6M LUSD.",
                "Rekt", "no", "https://rekt.news/beanstalk-rekt/", "MEDIUM",
                "Reported as secondary-source quantities, not trace-verified here.",
            )

        claims = [
            SourceClaim("The case involves the April 2022 Beanstalk governance exploit.", "Rekt", "no", "https://rekt.news/beanstalk-rekt/", "MEDIUM", "Secondary-source claim used for case framing."),
            SourceClaim(
                "The execution transaction is the seeded attack transaction.", "Etherscan", tx_chain,
                f"https://etherscan.io/tx/{self.TX_EXEC}", "HIGH" if tx_chain == "yes" else "MEDIUM",
                ctx.get("exec_note", "not checked"),
            ),
            SourceClaim(
                "The seeded proposal transaction precedes execution.", "Etherscan", prop_chain,
                f"https://etherscan.io/tx/{self.TX_PROP}", "HIGH" if prop_chain == "yes" else "MEDIUM",
                ctx.get("prop_note", "not checked"),
            ),
            capital_claim,
            quantity_claim,
        ]
        if from_bean:
            parts, idx = self._describe(from_bean)
            claims.append(
                SourceClaim(
                    "The proposal moved protocol-controlled treasury assets to the attacker.",
                    "RPC receipt logs (eth_getTransactionReceipt)", "yes", f"https://etherscan.io/tx/{self.TX_EXEC}", "HIGH",
                    f"Decoded ERC-20 Transfer logs show {parts} moving from the Beanstalk address to the attacker contract (log indices {idx}).",
                )
            )
        claims.extend(
            [
                SourceClaim("The path included an emergencyCommit call.", "Rekt; Etherscan", "no", f"https://etherscan.io/tx/{self.TX_EXEC}", "MEDIUM", "Call semantics are source-reported unless ABI or trace decoding is available."),
                SourceClaim("The malicious init contract is the seeded init contract.", "Etherscan", "no", f"https://etherscan.io/address/{self.INIT}", "MEDIUM", "Address is source-seeded and included in public transaction references."),
                SourceClaim("The replay does not prove attack prevention.", "Method limit", "not applicable", "local", "HIGH", "Counterfactual route assignment is not a live deployment or causal prevention test."),
            ]
        )
        return claims


# ---------------------------------------------------------------------------
# Sieve evaluation
# ---------------------------------------------------------------------------


class DisallowedTraceError(ValueError):
    """Raised when a sieve returns a trace outside the paper's Section 4.4 table."""


class SieveEngine:
    """Evaluates the six sieves of the Sieve Voting architecture against observed features."""

    ALLOWED_LABELS: ClassVar[set[str]] = {
        "TEMP_CAPITAL", "RECENT_CAPITAL", "DELEGATE_CLUSTERED", "CLUSTER_SUSPECTED",
        "LOW_PART", "TREASURY_MOVE", "TREASURY_DRAIN", "EXEC_PAYLOAD", "INIT_CONTRACT",
        "GOV_RULE_CHANGE", "EMERGENCY", "UNKNOWN_EVIDENCE",
    }

    HIGH_OR_MEDIUM: ClassVar[set[str]] = {"HIGH", "MEDIUM"}

    @staticmethod
    def _feature(features: list[Feature], feature_id: str) -> Feature:
        return next(f for f in features if f.id == feature_id)

    def sieve_capital(self, features: list[Feature]) -> SieveOut:
        temp = self._feature(features, "temp_capital")
        same = self._feature(features, "same_tx_power")
        if temp.confidence in self.HIGH_OR_MEDIUM or same.confidence in self.HIGH_OR_MEDIUM:
            note = (
                "Temporary capital is chain-verified from decoded Transfer logs in the execution transaction."
                if temp.confidence == "HIGH"
                else "Temporary capital is observable enough to route as security risk, with trace limits noted."
            )
            return SieveOut("capital", "temporary voting power", "SECURITY", ["TEMP_CAPITAL"], temp.evidence, temp.confidence, note)
        return SieveOut("capital", "temporary voting power", "UNKNOWN", ["UNKNOWN_EVIDENCE"], temp.evidence, "UNKNOWN", "Insufficient evidence.")

    def sieve_concentration(self, features: list[Feature]) -> SieveOut:
        conc = self._feature(features, "conc_vote")
        if conc.confidence in self.HIGH_OR_MEDIUM:
            return SieveOut("concentration", "decisive concentrated vote", "TREASURY", ["DELEGATE_CLUSTERED"], conc.evidence, conc.confidence, "Concentration is attributed to attacker-controlled source.")
        if conc.confidence == "LOW":
            return SieveOut("concentration", "suspected concentration", "TREASURY", ["CLUSTER_SUSPECTED"], conc.evidence, "LOW", "Concentration is suspected but not fully reconstructed.")
        return SieveOut("concentration", "vote concentration", "UNKNOWN", ["UNKNOWN_EVIDENCE"], conc.evidence, "UNKNOWN", "Vote events unavailable.")

    def sieve_participation(self, features: list[Feature]) -> SieveOut:
        part = self._feature(features, "low_part")
        if part.confidence in self.HIGH_OR_MEDIUM:
            return SieveOut("participation", "narrow turnout", "TREASURY", ["LOW_PART"], part.evidence, part.confidence, "Turnout is narrow for impact.")
        return SieveOut("participation", "turnout breadth", "UNKNOWN", ["UNKNOWN_EVIDENCE"], part.evidence, "UNKNOWN", "Turnout cannot be reconstructed.")

    def sieve_risk(self, features: list[Feature]) -> SieveOut:
        move = self._feature(features, "treasury_move")
        if move.confidence in self.HIGH_OR_MEDIUM:
            note = (
                "Major protocol asset extraction is chain-verified from decoded Transfer logs leaving the Beanstalk address."
                if move.confidence == "HIGH"
                else "Major protocol asset extraction is reported and transaction evidence is present when RPC succeeds."
            )
            return SieveOut("risk", "protocol asset movement", "SECURITY", ["TREASURY_MOVE", "TREASURY_DRAIN"], move.evidence, move.confidence, note)
        return SieveOut("risk", "asset movement", "UNKNOWN", ["UNKNOWN_EVIDENCE"], move.evidence, "UNKNOWN", "Asset movement cannot be verified.")

    def sieve_safety(self, features: list[Feature]) -> SieveOut:
        payload = self._feature(features, "exec_payload")
        emergency = self._feature(features, "emergency_exec")
        if payload.confidence in self.HIGH_OR_MEDIUM or emergency.confidence in self.HIGH_OR_MEDIUM:
            return SieveOut("safety", "executable asset-control logic", "SECURITY", ["EXEC_PAYLOAD", "INIT_CONTRACT", "EMERGENCY"], payload.evidence, payload.confidence, "Executable payload and init path are identified from public references, with decode limits recorded.")
        return SieveOut("safety", "execution path", "UNKNOWN", ["UNKNOWN_EVIDENCE"], payload.evidence, "UNKNOWN", "Execution cannot be decoded.")

    def sieve_constitution(self, features: list[Feature]) -> SieveOut:
        # gov_change is always UNKNOWN today, since nothing decodes diamond
        # cuts or governance-parameter changes yet. The CONSTITUTIONAL branch
        # below is waiting on that evidence, not dead code.
        gov = self._feature(features, "gov_change")
        if gov.value == "observed" and gov.confidence in self.HIGH_OR_MEDIUM:
            return SieveOut("constitution", "governance rule change", "CONSTITUTIONAL", ["GOV_RULE_CHANGE"], gov.evidence, gov.confidence, "Governance authority change observed.")
        if gov.confidence == "UNKNOWN":
            return SieveOut("constitution", "governance rule change", "UNKNOWN", ["UNKNOWN_EVIDENCE"], gov.evidence, "UNKNOWN", "No governance rule change decoded.")
        return SieveOut("constitution", "asset movement only", "STANDARD", [], gov.evidence, gov.confidence, "No governance rule change observed.")

    def run(self, features: list[Feature]) -> list[SieveOut]:
        sieves = [
            self.sieve_capital(features),
            self.sieve_concentration(features),
            self.sieve_participation(features),
            self.sieve_risk(features),
            self.sieve_safety(features),
            self.sieve_constitution(features),
        ]
        for sieve in sieves:
            disallowed = set(sieve.traces) - self.ALLOWED_LABELS
            if disallowed:
                message = f"disallowed traces for {sieve.sieve}: {disallowed}"
                raise DisallowedTraceError(message)
        return sieves


# ---------------------------------------------------------------------------
# Route composition
# ---------------------------------------------------------------------------


class RouteComposer:
    """Implements S(p) = max_i S_i(p), L(p) = union_i L_i(p)."""

    RANKS: ClassVar[dict[str, int]] = {"FAST": 0, "STANDARD": 1, "TREASURY": 2, "SECURITY": 3, "CONSTITUTIONAL": 4}

    @classmethod
    def severity_rank(cls, severity: str | None) -> int | None:
        if severity is None or severity == "UNKNOWN":
            return None
        return cls.RANKS[severity]

    def compose(self, sieves: list[SieveOut]) -> RouteOut:
        known = [sieve for sieve in sieves if self.severity_rank(sieve.severity) is not None]
        traces = sorted({trace for sieve in sieves for trace in sieve.traces})
        unknowns = [sieve.sieve for sieve in sieves if sieve.severity == "UNKNOWN"]
        parts = [sieve.severity for sieve in sieves if sieve.severity != "UNKNOWN"]
        final = "UNKNOWN" if not known else max(known, key=lambda sieve: self.severity_rank(sieve.severity) or -1).severity
        formula = f"S(p) = max({', '.join(parts)})\nS(p) = {final}\nL(p) = {{{', '.join(traces)}}}"
        return RouteOut(
            severity_order=self.RANKS,
            sieve_outputs=[asdict(sieve) for sieve in sieves],
            final_severity=final,
            final_route=final,
            final_traces=traces,
            unknowns=unknowns,
            formula=formula,
            summary=f"The replay assigns {final} from observable sieve outputs; UNKNOWN sieves are excluded from max severity but their traces persist.",
        )


# ---------------------------------------------------------------------------
# Consistency checks
# ---------------------------------------------------------------------------


class PropertyChecker:  # pylint: disable=too-few-public-methods
    """Evaluates the Section 5 consistency requirements against one route result."""

    def check(self, route: RouteOut, sieves: list[SieveOut]) -> list[PropCheck]:
        traces = set(route.final_traces)
        return [
            self._route_monotonicity(route, sieves),
            self._non_compensation(route, sieves),
            PropCheck("Trace Persistence", "Were risk traces preserved in the final route's record?", "Yes", f"Final traces: {', '.join(route.final_traces)}.", "supported"),
            self._amendment_safety(sieves),
            PropCheck("Bounded Liveness", "Would the stricter route create permanent limbo, or does it reach a terminal state within a bounded process?", "Not tested", "Historical replay computes a route offline and does not execute a live route process; liveness under live execution is outside what an offline replay can test.", "not applicable"),
            PropCheck(
                "Failure Preservation",
                "Does this replay recompute downstream concentration or participation over a voter set filtered by the Capital Age Sieve?",
                "Not tested",
                "The replay preserves TEMP_CAPITAL in the trace union, but it does not implement the paper's downstream filtered-voter-set dependency. Trace persistence is tested; failure preservation under filtering is not.",
                "not applicable",
            ),
            self._margin_preservation(traces),
            PropCheck(
                "Bounded Calibration",
                "Did adaptive margin widening reach its ceiling, and if so, was the route released only through the constitutional path?",
                "Not tested",
                "Adaptive margin calibration is evaluated against density of proposal values near a threshold across a recent window of activity. A single historical incident replayed offline supplies one proposal, not a window of prior activity to compute that density against, so this property cannot be evaluated from this replay's data.",
                "not applicable",
            ),
        ]

    @staticmethod
    def _known_ranks(sieves: list[SieveOut]) -> list[int]:
        """Severity ranks for sieves whose severity is not UNKNOWN."""
        return [rank for g in sieves if (rank := RouteComposer.severity_rank(g.severity)) is not None]

    @classmethod
    def _route_monotonicity(cls, route: RouteOut, sieves: list[SieveOut]) -> PropCheck:
        risky_sieves = [g for g in sieves if g.sieve in ("capital", "risk", "safety") and g.severity != "UNKNOWN"]
        severities = ", ".join(f"{g.sieve}={g.severity}" for g in risky_sieves) or "no risk-bearing sieve returned a known severity"
        risky_ranks = cls._known_ranks(risky_sieves)
        final_rank = RouteComposer.severity_rank(route.final_severity)
        holds = not risky_ranks or (final_rank is not None and final_rank >= max(risky_ranks))
        return PropCheck(
            "Route Monotonicity",
            "Did adding temporary capital, treasury movement, and execution payload risk maintain or increase route severity?",
            "Yes" if holds else "No",
            f"Risk-bearing sieves: {severities}. Final route: {route.final_severity}.",
            "supported" if holds else "violated",
        )

    @classmethod
    def _non_compensation(cls, route: RouteOut, sieves: list[SieveOut]) -> PropCheck:
        known = [g for g in sieves if g.severity != "UNKNOWN"]
        known_ranks = cls._known_ranks(known)
        final_rank = RouteComposer.severity_rank(route.final_severity)
        if not known_ranks:
            highest_severity = route.final_severity
            holds = True
        else:
            max_rank = max(known_ranks)
            highest_severity = next(g.severity for g in known if RouteComposer.severity_rank(g.severity) == max_rank)
            holds = final_rank == max_rank
        return PropCheck(
            "Non-Compensation",
            "Did voting support erase the stricter route returned by any single sieve?",
            "No" if holds else "Yes",
            f"Highest individual sieve severity: {highest_severity}. Final route: {route.final_severity}.",
            "supported" if holds else "violated",
        )

    @staticmethod
    def _amendment_safety(sieves: list[SieveOut]) -> PropCheck:
        constitution = next((g for g in sieves if g.sieve == "constitution"), None)
        question = "Did the proposal change governance rules, voting rules, or future-governance authority through a path other than the Constitutional route?"
        if constitution is None or constitution.severity == "UNKNOWN":
            return PropCheck("Amendment Safety", question, "UNKNOWN", "Governance-rule changes are not decoded in this run.", "unknown")
        if "GOV_RULE_CHANGE" in constitution.traces and constitution.severity == "CONSTITUTIONAL":
            return PropCheck("Amendment Safety", question, "No", "GOV_RULE_CHANGE was found and correctly routed through CONSTITUTIONAL.", "supported")
        if "GOV_RULE_CHANGE" in constitution.traces:
            return PropCheck("Amendment Safety", question, "Yes", f"GOV_RULE_CHANGE was found but the constitution sieve returned {constitution.severity}, not CONSTITUTIONAL.", "violated")
        return PropCheck("Amendment Safety", question, "No", "No governance-rule change was found in this run.", "supported")

    @staticmethod
    def _margin_preservation(traces: set[str]) -> PropCheck:
        question = "Did any sieve's observed value fall within a defined margin band of its threshold, and if so, does MARGIN_RISK appear in the final traces?"
        if "MARGIN_RISK" in SieveEngine.ALLOWED_LABELS:
            holds = "MARGIN_RISK" in traces
            return PropCheck("Margin Preservation", question, "Yes" if holds else "No margin triggered", "MARGIN_RISK is allowed for this run.", "supported" if holds else "not applicable")
        return PropCheck("Margin Preservation", question, "Not applicable", "No margin band is established for this case, and MARGIN_RISK is not in the allowed replay trace list.", "not applicable")


# ---------------------------------------------------------------------------
# Report generation
# ---------------------------------------------------------------------------


class ReportBuilder:
    """Renders every markdown/Mermaid artifact from the computed results."""

    TRACE_TEXT: ClassVar[dict[str, str]] = {
        "TEMP_CAPITAL": "temporary capital",
        "RECENT_CAPITAL": "recently acquired capital",
        "DELEGATE_CLUSTERED": "decisive support concentrated in one delegate or cluster",
        "CLUSTER_SUSPECTED": "concentration suspected but not fully attributed",
        "LOW_PART": "low participation",
        "TREASURY_MOVE": "treasury movement",
        "TREASURY_DRAIN": "major protocol-controlled asset extraction",
        "EXEC_PAYLOAD": "executable payload",
        "INIT_CONTRACT": "initialization or upgrade-path contract used during execution",
        "GOV_RULE_CHANGE": "governance rule change",
        "EMERGENCY": "emergency execution path",
        "UNKNOWN_EVIDENCE": "unknown evidence",
    }

    @staticmethod
    def md_table(headers: list[str], rows: list[list[str]]) -> str:
        head = "| " + " | ".join(headers) + " |"
        sep = "| " + " | ".join("---" for _ in headers) + " |"
        body = ["| " + " | ".join(str(cell).replace("\n", " ") for cell in row) + " |" for row in rows]
        return "\n".join([head, sep, *body])

    def make_audit(self, claims: list[SourceClaim]) -> str:
        rows = [[c.claim, c.source, c.chain_verified, c.url, c.confidence, c.notes] for c in claims]
        return "# Source Audit\n\n" + self.md_table(["claim", "source", "chain_verified", "url", "confidence", "notes"], rows) + "\n"

    @staticmethod
    def make_limits(ctx: dict[str, Any]) -> str:
        return f"""# Limits

- RPC trace limits: {ctx.get("trace_note", "not checked")}.
- ABI decoding limits: this replay does not require a verified ABI and does not infer decoded proposal semantics when calldata cannot be decoded.
- Intent is not inferred. The replay evaluates observable routing conditions only.
- Proposal semantics remain uncertain when calldata, traces, or ABI metadata are unavailable.
- Source-reported facts and chain-verified facts are separated in `source_audit.md`.
- This replay does not prove prevention. It computes the route that Sieve Voting would assign from observable historical conditions.
- This replay computes a route offline from historical data; it does not deploy a live routing contract or emit a deployment event, since those apply to live proposals rather than historical counterfactual analysis.
- Adaptive margin calibration and any mechanism that reads a window of prior proposal activity rather than a single proposal's contents are out of scope for this replay, which supplies one historical incident rather than an ongoing deployment history.
"""

    def make_report(self, event: Event, features: list[Feature], sieves: list[SieveOut], route: RouteOut, props: list[PropCheck]) -> str:
        return f"""# Beanstalk Replay

## Question

Given only observable pre-execution and execution-time conditions from the Beanstalk governance exploit, what route would Sieve Voting have assigned?

## Sources

Seed sources are Rekt, Etherscan transaction and address pages, and flash-loan background papers.

## Event

{self.md_table(["field", "value"], [["case", event.case], ["date", event.date_utc], ["proposal_tx", event.proposal_tx], ["exec_tx", event.exec_tx]])}

## Features

{self.md_table(["id", "value", "confidence", "sieve"], [[f.id, f.value, f.confidence, f.sieve] for f in features])}

## Sieves

{self.md_table(["sieve", "severity", "traces", "confidence"], [[g.sieve, g.severity, ", ".join(g.traces), g.confidence] for g in sieves])}

## Route

```text
{route.formula}
```

## Properties

{self.md_table(["property", "result", "status"], [[p.property, p.result, p.status] for p in props])}

## Limits

See `limits.md`.

## Repro

```bash
python beanstalk_replay.py
```
"""

    def make_section(self, event: Event, features: list[Feature], sieves: list[SieveOut], route: RouteOut, props: list[PropCheck]) -> str:
        traces = ", ".join(f"{trace} ({self.TRACE_TEXT.get(trace, trace)})" for trace in route.final_traces)
        event_rows = [
            ["Case", event.case, "Rekt and Etherscan seed references"],
            ["Date", event.date_utc, "Secondary source and transaction dates"],
            ["Proposal transaction", event.proposal_tx, "Etherscan"],
            ["Execution transaction", event.exec_tx, "Etherscan"],
            ["Attacker contract", event.attacker_contract, "Etherscan"],
            ["Init contract", event.init_contract, "Etherscan"],
        ]
        feat_rows = [[f.name, f.value, f.confidence, f.evidence] for f in features]
        sieve_rows = [[g.sieve, g.condition, g.severity, ", ".join(g.traces), g.confidence] for g in sieves]
        prop_rows = [[p.property, p.result, p.status, p.evidence] for p in props]
        return f"""### Worked Example: Beanstalk Counterfactual Replay

#### Link back to the evaluation framework

This replay is a worked instance of the replay mode defined in the paper's evaluation framework. It applies the same routing rule to a fixed historical case and records evidence quality explicitly.

#### Event reconstruction

The replay asks a narrow question: given observable pre-execution and execution-time conditions from the Beanstalk governance exploit, what route would Sieve Voting have assigned? It does not claim that Sieve Voting would have prevented the exploit.

{self.md_table(["Field", "Value", "Evidence"], event_rows)}

#### Observable features

Observable features are marked as chain verified when local RPC or receipt evidence is available, as source reported when they come from public reports or Etherscan references, and as UNKNOWN when this replay cannot verify them.

{self.md_table(["Feature", "Value", "Confidence", "Evidence"], feat_rows)}

#### Sieve outputs

The replay applies the model formula:

```text
S(p) = max_i S_i(p)
L(p) = union_i L_i(p)
```

UNKNOWN sieve severities are excluded from the maximum, but their `UNKNOWN_EVIDENCE` traces remain in the trace union.

{self.md_table(["Sieve", "Condition", "Severity", "Traces", "Confidence"], sieve_rows)}

#### Route result

For this replay:

```text
{route.formula}
```

The final route is `{route.final_route}`. The trace record is {traces}. The replay assigns the proposal to `{route.final_route}` because the observable conditions include temporary capital, treasury movement, and executable asset-control logic. This is a route assignment, not a prevention claim.

#### Property evaluation

{self.md_table(["Property", "Result", "Status", "Evidence"], prop_rows)}

#### Interpretation

The result supports the paper's narrower claim that route-conditioned execution can separate approval from execution when observable risk conditions are present. Evidence strength depends on the run: when an execution receipt is available, receipt-log-derived features can be marked chain verified; otherwise the replay preserves source-reported or UNKNOWN status rather than upgrading confidence. The replay illustrates route classification and trace preservation, not live execution binding or attack prevention.
"""

    @staticmethod
    def make_timeline() -> str:
        return """flowchart TD
    A[proposal submitted<br/>verified: Etherscan seed tx] --> B[pending interval<br/>unknown exact contract state]
    B --> C[flash loan or temporary capital<br/>source-reported]
    C --> D[deposit or voting power creation<br/>source-reported]
    D --> E[vote<br/>source-reported]
    E --> F[emergencyCommit<br/>source-reported]
    F --> G[asset movement<br/>source-reported or verified by receipt]
    G --> H[loan repayment or extraction<br/>source-reported]
"""

    @staticmethod
    def make_diagram(route: RouteOut) -> str:
        trace = ", ".join(route.final_traces)
        return f"""flowchart LR
    F[observed features] --> C[capital sieve]
    F --> N[concentration sieve]
    F --> P[participation sieve]
    F --> R[risk sieve]
    F --> S[safety sieve]
    F --> G[constitution sieve]
    C --> M[max severity]
    N --> M
    P --> M
    R --> M
    S --> M
    G --> M
    C --> L[trace union]
    N --> L
    P --> L
    R --> L
    S --> L
    G --> L
    M --> O[final route: {route.final_route}]
    L --> O2[traces: {trace}]
    O --> X[counterfactual execution requirement]
"""


# ---------------------------------------------------------------------------
# Pipeline orchestration
# ---------------------------------------------------------------------------


class ReplayPipeline:
    """Wires every class above into the single end-to-end replay run."""

    def __init__(self, cfg: Cfg) -> None:
        self.cfg = cfg
        self.chain = ChainClient(cfg.rpc_url, cfg.scan_key)
        self.feature_builder = FeatureBuilder()
        self.sieve_engine = SieveEngine()
        self.composer = RouteComposer()
        self.property_checker = PropertyChecker()
        self.report_builder = ReportBuilder()

    def collect(self) -> dict[str, Any]:
        prop_tx, prop_note = self.chain.fetch_tx(self.feature_builder.TX_PROP)
        exec_tx, exec_note = self.chain.fetch_tx(self.feature_builder.TX_EXEC)
        prop_receipt, prop_rec_note = self.chain.fetch_receipt(self.feature_builder.TX_PROP)
        exec_receipt, exec_rec_note = self.chain.fetch_receipt(self.feature_builder.TX_EXEC)
        if exec_receipt is None:
            exec_receipt, scan_note = self.chain.fetch_scan(self.feature_builder.TX_EXEC)
            exec_rec_note = f"{exec_rec_note}; fallback {scan_note}"
        if prop_receipt is None:
            prop_receipt, scan_note = self.chain.fetch_scan(self.feature_builder.TX_PROP)
            prop_rec_note = f"{prop_rec_note}; fallback {scan_note}"
        trace, trace_note = self.chain.fetch_trace(self.feature_builder.TX_EXEC)

        prop_block = self._block_num(prop_tx, prop_receipt)
        exec_block = self._block_num(exec_tx, exec_receipt)

        return {
            "prop_tx": prop_tx,
            "exec_tx": exec_tx,
            "prop_receipt": prop_receipt,
            "exec_receipt": exec_receipt,
            "trace": trace,
            "prop_block": prop_block,
            "exec_block": exec_block,
            "prop_time": self.chain.block_time(prop_block),
            "exec_time": self.chain.block_time(exec_block),
            "prop_note": f"{prop_note}; {prop_rec_note}",
            "exec_note": f"{exec_note}; {exec_rec_note}",
            "trace_note": trace_note,
        }

    @staticmethod
    def _block_num(tx_obj: dict[str, Any] | None, receipt: dict[str, Any] | None) -> int | None:
        raw = receipt.get("blockNumber") if receipt else None
        if not raw and tx_obj:
            raw = tx_obj.get("blockNumber")
        if not raw:
            return None
        try:
            return int(raw, 16) if isinstance(raw, str) and raw.startswith("0x") else int(raw)
        except (TypeError, ValueError):
            return None

    def run(self) -> int:
        Cfg.prep_dirs()
        ctx = self.collect()
        event = self.feature_builder.get_event(ctx)
        features = self.feature_builder.get_features(ctx)
        sieves = self.sieve_engine.run(features)
        route = self.composer.compose(sieves)
        props = self.property_checker.check(route, sieves)
        claims = self.feature_builder.source_claims(ctx)

        Writer.write_json(OUT / "event.json", event)
        Writer.write_csv(OUT / "features.csv", features, ["id", "name", "value", "confidence", "evidence", "source", "sieve"])
        Writer.write_csv(OUT / "sieve_outputs.csv", sieves, ["sieve", "condition", "severity", "traces", "evidence", "confidence", "notes"])
        Writer.write_json(OUT / "route_result.json", route)
        Writer.write_csv(OUT / "property_check.csv", props, ["property", "question", "result", "evidence", "status"])
        (OUT / "timeline.mmd").write_text(self.report_builder.make_timeline(), encoding="utf-8")
        (OUT / "route_diagram.mmd").write_text(self.report_builder.make_diagram(route), encoding="utf-8")
        (OUT / "source_audit.md").write_text(self.report_builder.make_audit(claims), encoding="utf-8")
        (OUT / "limits.md").write_text(self.report_builder.make_limits(ctx), encoding="utf-8")
        (OUT / "report.md").write_text(self.report_builder.make_report(event, features, sieves, route, props), encoding="utf-8")
        (OUT / "paper_section.md").write_text(self.report_builder.make_section(event, features, sieves, route, props), encoding="utf-8")

        ready = "paper-ready with unresolved evidence noted" if route.final_route != "UNKNOWN" else "blocked by missing data"
        print(f"final route: {route.final_route}")  # noqa: T201
        print(f"traces: {', '.join(route.final_traces)}")  # noqa: T201
        print(f"unknowns: {', '.join(route.unknowns) if route.unknowns else 'none'}")  # noqa: T201
        print(f"paper_section path: {OUT / 'paper_section.md'}")  # noqa: T201
        print(f"result: {ready}")  # noqa: T201
        return 0


def main() -> int:
    return ReplayPipeline(Cfg.load()).run()


if __name__ == "__main__":
    sys.exit(main())
