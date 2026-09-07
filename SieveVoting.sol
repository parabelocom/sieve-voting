// SPDX-License-Identifier: Apache-2.0
//
// Copyright 2026 Raul Badillo, Parabelo
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
pragma solidity ^0.8.24;

// EXPERIMENTAL / UNAUDITED RESEARCH SKETCH.
// This contract is intentionally conservative: unknown evidence fails closed,
// route reevaluation can only escalate automatically, and high-severity routes
// can require an explicit completion authority in addition to a delay.

interface IGovernorMinimal {
    function proposalSnapshot(uint256 proposalId) external view returns (uint256);
    function proposalProposer(uint256 proposalId) external view returns (address);
    function proposalVotes(uint256 proposalId)
        external
        view
        returns (uint256 againstVotes, uint256 forVotes, uint256 abstainVotes);
    function quorum(uint256 timepoint) external view returns (uint256);
    function getVotes(address account, uint256 timepoint) external view returns (uint256);
}

enum Severity {
    UNKNOWN,
    FAST,
    STANDARD,
    TREASURY,
    SECURITY,
    CONSTITUTIONAL
}

struct SieveOut {
    Severity severity;
    bool known;
    bytes32[] traces;
}

struct RouteRecord {
    Severity severity;
    bytes32[] traces;
    uint64 assignedAt;
    Severity completedFor;
    bytes32 completionEvidenceHash;
    bool exists;
    bool consumed;
}

library Traces {
    bytes32 internal constant TEMP_CAPITAL = "TEMP_CAPITAL";
    bytes32 internal constant CLUSTER_SUSPECTED = "CLUSTER_SUSPECTED";
    bytes32 internal constant LOW_PART = "LOW_PART";
    bytes32 internal constant MARGIN_RISK = "MARGIN_RISK";
    bytes32 internal constant TREASURY_MOVE = "TREASURY_MOVE";
    bytes32 internal constant EXEC_PAYLOAD = "EXEC_PAYLOAD";
    bytes32 internal constant GOV_RULE_CHANGE = "GOV_RULE_CHANGE";
    bytes32 internal constant UNKNOWN_EVIDENCE = "UNKNOWN_EVIDENCE";
}

contract SieveVoting {
    IGovernorMinimal public immutable governor;
    address public immutable constitutionAuth;
    address public executionController;
    address public approvalAuthority;

    mapping(bytes32 => RouteRecord) private routes;
    mapping(bytes32 => bool) public unresolvedEvidence;
    mapping(uint256 => bool) public approvalRegistered;
    mapping(uint256 => bytes32) public approvedActionHash;
    mapping(Severity => uint64) public requiredDelay;
    mapping(Severity => bool) public requiresCompletion;
    mapping(Severity => address) public completionAuthority;
    mapping(bytes4 => bool) public dangerousSelectors;
    mapping(address => mapping(bytes4 => bool)) public fastSelectors;

    // Economic exposure is deliberately supplied by the deployment-specific
    // adapter in one declared unit. It is not inferred from msg.value alone.
    uint256 public treasuryThreshold = 1_000_000 ether;
    uint256 public marginWidth = 30_000 ether;

    uint256 public constant capitalWindow = 7200;
    uint256 public constant concentrationBps = 3_000;
    uint256 public constant participationBps = 15_000;

    event RouteAssigned(bytes32 indexed actionId, uint256 indexed proposalId, Severity severity, bytes32[] traces);
    event RouteReevaluated(bytes32 indexed actionId, Severity oldSeverity, Severity newSeverity, bytes32[] newTraces);
    event RouteCompleted(bytes32 indexed actionId, Severity severity, bytes32 evidenceHash);
    event RouteConsumed(bytes32 indexed actionId, Severity severity);
    event ParamChanged(string parameter, uint256 indexed newValue);
    event ExecutionControllerChanged(address indexed oldController, address indexed newController);
    event ApprovalAuthorityChanged(address indexed oldAuthority, address indexed newAuthority);
    event ProposalApprovalChanged(uint256 indexed proposalId, bool approved);
    event ApprovedActionCommitted(uint256 indexed proposalId, bytes32 indexed actionHash, bool approved);
    event CompletionAuthorityChanged(Severity indexed severity, address indexed authority, bool required);
    event EvidenceResolutionChanged(bytes32 indexed actionId, bool unresolved);

    error NotAuthority();
    error InvalidGovernor();
    error NotExecutionController();
    error InvalidProposalId();
    error ProposalNotApproved(uint256 proposalId);
    error PayloadNotApproved(uint256 proposalId, bytes32 suppliedActionHash);
    error NotApprovalAuthority();
    error InvalidTarget();
    error UnknownRoute(bytes32 actionId);
    error RoutePending(bytes32 actionId, Severity severity, uint64 readyAt);
    error RouteIncomplete(bytes32 actionId, Severity severity);
    error AlreadyConsumed(bytes32 actionId);
    error MissingCompletionAuthority(Severity severity);
    error RouteMissing(bytes32 actionId);
    error InvalidSeverity();
    error InvalidMargin();

    constructor(address authority, IGovernorMinimal gov) {
        if (authority == address(0)) revert NotAuthority();
        if (address(gov) == address(0)) revert InvalidGovernor();
        constitutionAuth = authority;
        governor = gov;
        approvalAuthority = address(gov);

        requiredDelay[Severity.FAST] = 0;
        requiredDelay[Severity.STANDARD] = 1 hours;
        requiredDelay[Severity.TREASURY] = 1 days;
        requiredDelay[Severity.SECURITY] = 7 days;
        requiredDelay[Severity.CONSTITUTIONAL] = 21 days;

        requiresCompletion[Severity.TREASURY] = true;
        requiresCompletion[Severity.SECURITY] = true;
        requiresCompletion[Severity.CONSTITUTIONAL] = true;

        dangerousSelectors[0x3659cfe6] = true; // upgradeTo(address)
        dangerousSelectors[0x4f1ef286] = true; // upgradeToAndCall(address,bytes)
    }

    modifier onlyConstitutional() {
        if (msg.sender != constitutionAuth) revert NotAuthority();
        _;
    }

    modifier onlyExecutionController() {
        if (msg.sender != executionController || msg.sender == address(0)) {
            revert NotExecutionController();
        }
        _;
    }


    modifier onlyApprovalAuthority() {
        if (msg.sender != approvalAuthority || msg.sender == address(0)) {
            revert NotApprovalAuthority();
        }
        _;
    }

    modifier onlyRouteAuthority() {
        if (msg.sender != executionController && msg.sender != address(governor)) {
            revert NotAuthority();
        }
        _;
    }

    function setExecutionController(address newController) external onlyConstitutional {
        if (newController == address(0)) revert NotExecutionController();
        address old = executionController;
        executionController = newController;
        emit ExecutionControllerChanged(old, newController);
    }

    function setApprovalAuthority(address newAuthority) external onlyConstitutional {
        if (newAuthority == address(0)) revert NotApprovalAuthority();
        address old = approvalAuthority;
        approvalAuthority = newAuthority;
        emit ApprovalAuthorityChanged(old, newAuthority);
    }

    function setProposalApproval(
        uint256 proposalId,
        address to,
        uint256 value,
        bytes calldata data,
        bool isDelCall,
        bool approved
    ) external onlyApprovalAuthority {
        if (proposalId == 0) revert InvalidProposalId();
        approvalRegistered[proposalId] = approved;
        bytes32 payloadHash = approvedPayloadHash(to, value, data, isDelCall);
        approvedActionHash[proposalId] = approved ? payloadHash : bytes32(0);
        emit ProposalApprovalChanged(proposalId, approved);
        emit ApprovedActionCommitted(proposalId, payloadHash, approved);
    }

    function setDelay(Severity severity, uint64 newDelay) external onlyConstitutional {
        if (severity == Severity.UNKNOWN) revert InvalidSeverity();
        requiredDelay[severity] = newDelay;
        emit ParamChanged("requiredDelay", newDelay);
    }

    function setCompletionPolicy(Severity severity, bool required, address authority) external onlyConstitutional {
        if (severity == Severity.UNKNOWN) revert InvalidSeverity();
        if (required && authority == address(0)) revert MissingCompletionAuthority(severity);
        requiresCompletion[severity] = required;
        completionAuthority[severity] = authority;
        emit CompletionAuthorityChanged(severity, authority, required);
    }

    function setTreasury(uint256 newThreshold) external onlyConstitutional {
        if (newThreshold < marginWidth) revert InvalidMargin();
        treasuryThreshold = newThreshold;
        emit ParamChanged("treasuryThreshold", newThreshold);
    }

    function setMargin(uint256 newWidth) external onlyConstitutional {
        if (newWidth > treasuryThreshold) revert InvalidMargin();
        marginWidth = newWidth;
        emit ParamChanged("marginWidth", newWidth);
    }

    function setDangerSel(bytes4 selector, bool isDangerous) external onlyConstitutional {
        dangerousSelectors[selector] = isDangerous;
    }

    function setFastSelector(address target, bytes4 selector, bool isFast) external onlyConstitutional {
        if (target == address(0)) revert InvalidTarget();
        fastSelectors[target][selector] = isFast;
    }

    function actionId(uint256 proposalId, address to, uint256 value, bytes calldata data, bool isDelCall)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(proposalId, to, value, data, isDelCall, block.chainid, address(this)));
    }

    function approvedPayloadHash(address to, uint256 value, bytes calldata data, bool isDelCall)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(to, value, data, isDelCall, block.chainid, address(this)));
    }

    function getRoute(bytes32 id)
        external
        view
        returns (
            Severity severity,
            bytes32[] memory traces,
            uint64 assignedAt,
            Severity completedFor,
            bytes32 completionEvidenceHash,
            bool exists,
            bool consumed
        )
    {
        RouteRecord storage record = routes[id];
        return (
            record.severity,
            record.traces,
            record.assignedAt,
            record.completedFor,
            record.completionEvidenceHash,
            record.exists,
            record.consumed
        );
    }

    function sieveCapAge(uint256 proposalId) public view virtual returns (SieveOut memory) {
        if (proposalId == 0) return _unknown();
        uint256 snapshot = governor.proposalSnapshot(proposalId);
        address proposer = governor.proposalProposer(proposalId);
        uint256 votesAtSnapshot = governor.getVotes(proposer, snapshot);
        uint256 priorTimepoint = snapshot > capitalWindow ? snapshot - capitalWindow : 0;
        uint256 votesBefore = governor.getVotes(proposer, priorTimepoint);

        if (votesAtSnapshot > 0 && votesBefore == 0) {
            return _single(Severity.SECURITY, Traces.TEMP_CAPITAL);
        }
        return _clean();
    }

    function sieveConcentration(uint256 proposalId) public view virtual returns (SieveOut memory) {
        if (proposalId == 0) return _unknown();
        uint256 snapshot = governor.proposalSnapshot(proposalId);
        address proposer = governor.proposalProposer(proposalId);
        (, uint256 forVotes, ) = governor.proposalVotes(proposalId);
        if (forVotes == 0) return _unknown();

        uint256 proposerVotes = governor.getVotes(proposer, snapshot);
        uint256 shareBps = (proposerVotes * 10_000) / forVotes;
        if (shareBps >= concentrationBps) {
            return _single(Severity.TREASURY, Traces.CLUSTER_SUSPECTED);
        }
        return _clean();
    }

    function sieveParticipation(uint256 proposalId) public view virtual returns (SieveOut memory) {
        if (proposalId == 0) return _unknown();
        uint256 snapshot = governor.proposalSnapshot(proposalId);
        (uint256 againstVotes, uint256 forVotes, uint256 abstainVotes) = governor.proposalVotes(proposalId);
        uint256 turnout = againstVotes + forVotes + abstainVotes;
        uint256 requiredQuorum = governor.quorum(snapshot);
        if (requiredQuorum == 0) return _unknown();

        uint256 healthyFloor = (requiredQuorum * participationBps) / 10_000;
        if (turnout < healthyFloor) {
            return _single(Severity.TREASURY, Traces.LOW_PART);
        }
        return _clean();
    }

    function sieveRisk(uint256 declaredEconomicExposure) public view virtual returns (SieveOut memory) {
        if (declaredEconomicExposure >= treasuryThreshold) {
            return _single(Severity.TREASURY, Traces.TREASURY_MOVE);
        }
        uint256 lowerBound = treasuryThreshold > marginWidth ? treasuryThreshold - marginWidth : 0;
        if (declaredEconomicExposure >= lowerBound && declaredEconomicExposure > 0) {
            bytes32[] memory traces = new bytes32[](2);
            traces[0] = Traces.TREASURY_MOVE;
            traces[1] = Traces.MARGIN_RISK;
            return SieveOut(Severity.TREASURY, true, traces);
        }
        return _clean();
    }

    function sieveSafety(bytes calldata data, bool isDelCall) public view virtual returns (SieveOut memory) {
        if (isDelCall) {
            return _single(Severity.SECURITY, Traces.EXEC_PAYLOAD);
        }
        if (data.length >= 4) {
            bytes4 selector = bytes4(data);
            if (dangerousSelectors[selector]) {
                return _single(Severity.SECURITY, Traces.EXEC_PAYLOAD);
            }
        }
        return _clean();
    }

    function sieveConstitutional(address to) public view virtual returns (SieveOut memory) {
        if (to == address(governor)) {
            return _single(Severity.CONSTITUTIONAL, Traces.GOV_RULE_CHANGE);
        }
        return _clean();
    }

    function _baseline(address to, bytes calldata data) private view returns (Severity) {
        if (data.length >= 4 && fastSelectors[to][bytes4(data)]) {
            return Severity.FAST;
        }
        return Severity.STANDARD;
    }

    function _clean() private pure returns (SieveOut memory) {
        return SieveOut(Severity.FAST, true, new bytes32[](0));
    }

    function _unknown() internal pure returns (SieveOut memory) {
        bytes32[] memory traces = new bytes32[](1);
        traces[0] = Traces.UNKNOWN_EVIDENCE;
        return SieveOut(Severity.UNKNOWN, false, traces);
    }

    function _single(Severity severity, bytes32 trace) private pure returns (SieveOut memory) {
        bytes32[] memory traces = new bytes32[](1);
        traces[0] = trace;
        return SieveOut(severity, true, traces);
    }

    function _composeRoute(
        uint256 proposalId,
        address to,
        uint256 declaredEconomicExposure,
        bytes calldata data,
        bool isDelCall
    ) internal view returns (Severity severity, bytes32[] memory traces, bool hasUnresolvedEvidence) {
        SieveOut[6] memory outputs = [
            sieveCapAge(proposalId),
            sieveConcentration(proposalId),
            sieveParticipation(proposalId),
            sieveRisk(declaredEconomicExposure),
            sieveSafety(data, isDelCall),
            sieveConstitutional(to)
        ];

        severity = _baseline(to, data);
        bool hasKnown = false;
        uint256 traceCount = 0;
        for (uint256 i = 0; i < outputs.length; ) {
            if (!outputs[i].known) {
                hasUnresolvedEvidence = true;
            } else {
                hasKnown = true;
                if (uint8(outputs[i].severity) > uint8(severity)) {
                    severity = outputs[i].severity;
                }
            }
            traceCount += outputs[i].traces.length;
            unchecked {
                ++i;
            }
        }

        traces = new bytes32[](traceCount);
        uint256 cursor = 0;
        for (uint256 i = 0; i < outputs.length; ) {
            for (uint256 j = 0; j < outputs[i].traces.length; ) {
                traces[cursor] = outputs[i].traces[j];
                unchecked {
                    ++cursor;
                    ++j;
                }
            }
            unchecked {
                ++i;
            }
        }

        // UNKNOWN does not participate in the maximum of known outputs. It is
        // recorded separately and blocks authorization until resolved. If no
        // sieve yields a known output, the route itself remains UNKNOWN.
        if (!hasKnown) severity = Severity.UNKNOWN;
    }

    function requestRoute(
        uint256 proposalId,
        address to,
        uint256 value,
        uint256 declaredEconomicExposure,
        bytes calldata data,
        bool isDelCall
    ) external onlyRouteAuthority returns (bytes32 id) {
        if (proposalId == 0) revert InvalidProposalId();
        if (!approvalRegistered[proposalId]) revert ProposalNotApproved(proposalId);
        if (to == address(0)) revert InvalidTarget();
        _requireApprovedPayload(proposalId, to, value, data, isDelCall);
        id = actionId(proposalId, to, value, data, isDelCall);
        _refreshRoute(id, proposalId, to, declaredEconomicExposure, data, isDelCall);
    }

    function _refreshRoute(
        bytes32 id,
        uint256 proposalId,
        address to,
        uint256 declaredEconomicExposure,
        bytes calldata data,
        bool isDelCall
    ) internal returns (RouteRecord storage record) {
        record = routes[id];
        if (record.consumed) revert AlreadyConsumed(id);

        (Severity freshSeverity, bytes32[] memory freshTraces, bool isUnresolved) =
            _composeRoute(proposalId, to, declaredEconomicExposure, data, isDelCall);

        if (unresolvedEvidence[id] != isUnresolved) {
            unresolvedEvidence[id] = isUnresolved;
            emit EvidenceResolutionChanged(id, isUnresolved);
        }

        if (!record.exists) {
            record.severity = freshSeverity;
            record.assignedAt = uint64(block.timestamp);
            record.exists = true;
            _mergeTraces(record, freshTraces);
            emit RouteAssigned(id, proposalId, freshSeverity, freshTraces);
            return record;
        }

        _mergeTraces(record, freshTraces);

        if (uint8(freshSeverity) > uint8(record.severity)) {
            Severity oldSeverity = record.severity;
            record.severity = freshSeverity;
            record.assignedAt = uint64(block.timestamp);
            record.completedFor = Severity.UNKNOWN;
            record.completionEvidenceHash = bytes32(0);
            emit RouteReevaluated(id, oldSeverity, freshSeverity, freshTraces);
        }
    }

    function _mergeTraces(RouteRecord storage record, bytes32[] memory newTraces) private {
        for (uint256 i = 0; i < newTraces.length; ) {
            bytes32 trace = newTraces[i];
            if (!_contains(record.traces, trace)) {
                record.traces.push(trace);
            }
            unchecked {
                ++i;
            }
        }
    }

    function _contains(bytes32[] storage values, bytes32 needle) private view returns (bool) {
        for (uint256 i = 0; i < values.length; ) {
            if (values[i] == needle) return true;
            unchecked {
                ++i;
            }
        }
        return false;
    }

    function markRouteCompleted(bytes32 id, bytes32 evidenceHash) external {
        RouteRecord storage record = routes[id];
        if (!record.exists) revert RouteMissing(id);
        if (record.consumed) revert AlreadyConsumed(id);
        Severity severity = record.severity;
        if (!requiresCompletion[severity]) revert RouteIncomplete(id, severity);
        address authority = completionAuthority[severity];
        if (authority == address(0)) revert MissingCompletionAuthority(severity);
        if (msg.sender != authority) revert NotAuthority();

        record.completedFor = severity;
        record.completionEvidenceHash = evidenceHash;
        emit RouteCompleted(id, severity, evidenceHash);
    }

    function routeSatisfied(bytes32 id) public view returns (bool) {
        RouteRecord storage record = routes[id];
        if (!record.exists || record.consumed || record.severity == Severity.UNKNOWN || unresolvedEvidence[id]) {
            return false;
        }

        uint64 readyAt = record.assignedAt + requiredDelay[record.severity];
        if (block.timestamp < readyAt) return false;

        if (requiresCompletion[record.severity] && uint8(record.completedFor) < uint8(record.severity)) {
            return false;
        }
        return true;
    }

    function authorizeExecution(
        uint256 proposalId,
        address to,
        uint256 value,
        uint256 declaredEconomicExposure,
        bytes calldata data,
        bool isDelCall
    ) external onlyExecutionController returns (bytes32 id) {
        if (proposalId == 0) revert InvalidProposalId();
        if (!approvalRegistered[proposalId]) revert ProposalNotApproved(proposalId);
        if (to == address(0)) revert InvalidTarget();
        _requireApprovedPayload(proposalId, to, value, data, isDelCall);

        id = actionId(proposalId, to, value, data, isDelCall);
        RouteRecord storage record =
            _refreshRoute(id, proposalId, to, declaredEconomicExposure, data, isDelCall);

        if (record.severity == Severity.UNKNOWN || unresolvedEvidence[id]) revert UnknownRoute(id);

        uint64 readyAt = record.assignedAt + requiredDelay[record.severity];
        if (block.timestamp < readyAt) {
            revert RoutePending(id, record.severity, readyAt);
        }
        if (requiresCompletion[record.severity] && uint8(record.completedFor) < uint8(record.severity)) {
            revert RouteIncomplete(id, record.severity);
        }

        record.consumed = true;
        emit RouteConsumed(id, record.severity);
    }

    function _requireApprovedPayload(
        uint256 proposalId,
        address to,
        uint256 value,
        bytes calldata data,
        bool isDelCall
    ) private view {
        bytes32 supplied = approvedPayloadHash(to, value, data, isDelCall);
        if (approvedActionHash[proposalId] != supplied) {
            revert PayloadNotApproved(proposalId, supplied);
        }
    }
}
