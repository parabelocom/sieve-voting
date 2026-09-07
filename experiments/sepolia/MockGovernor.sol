// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

// TEST INFRASTRUCTURE ONLY. Not part of the Sieve Voting mechanism.
interface ISieveExperimentCore {
    function setProposalApproval(
        uint256 proposalId,
        address to,
        uint256 value,
        bytes calldata data,
        bool isDelCall,
        bool approved
    ) external;
    function requestRoute(
        uint256 proposalId,
        address to,
        uint256 value,
        uint256 declaredEconomicExposure,
        bytes calldata data,
        bool isDelCall
    ) external returns (bytes32);
}

contract MockGovernor {
    struct Proposal {
        uint256 snapshot;
        address proposer;
        uint256 againstVotes;
        uint256 forVotes;
        uint256 abstainVotes;
        uint256 quorumAtSnapshot;
    }

    mapping(uint256 => Proposal) private proposals;
    mapping(address => mapping(uint256 => uint256)) private votingPower;

    function configureProposal(
        uint256 proposalId,
        uint256 snapshot,
        address proposer,
        uint256 againstVotes,
        uint256 forVotes,
        uint256 abstainVotes,
        uint256 quorumAtSnapshot
    ) external {
        proposals[proposalId] = Proposal(
            snapshot, proposer, againstVotes, forVotes, abstainVotes, quorumAtSnapshot
        );
    }

    function setVotingPower(address account, uint256 timepoint, uint256 votes) external {
        votingPower[account][timepoint] = votes;
    }

    function proposalSnapshot(uint256 proposalId) external view returns (uint256) {
        return proposals[proposalId].snapshot;
    }

    function proposalProposer(uint256 proposalId) external view returns (address) {
        return proposals[proposalId].proposer;
    }

    function proposalVotes(uint256 proposalId)
        external
        view
        returns (uint256 againstVotes, uint256 forVotes, uint256 abstainVotes)
    {
        Proposal storage proposal = proposals[proposalId];
        return (proposal.againstVotes, proposal.forVotes, proposal.abstainVotes);
    }

    function quorum(uint256 timepoint) external view returns (uint256) {
        // Experiments use snapshot == proposal id so lookup remains deterministic.
        return proposals[timepoint].quorumAtSnapshot;
    }

    function getVotes(address account, uint256 timepoint) external view returns (uint256) {
        return votingPower[account][timepoint];
    }

    function setApproval(
        ISieveExperimentCore core,
        uint256 proposalId,
        address to,
        uint256 value,
        bytes calldata data,
        bool isDelCall,
        bool approved
    ) external {
        core.setProposalApproval(proposalId, to, value, data, isDelCall, approved);
    }

    function route(
        ISieveExperimentCore core,
        uint256 proposalId,
        address to,
        uint256 value,
        uint256 declaredEconomicExposure,
        bytes calldata data,
        bool isDelCall
    ) external returns (bytes32) {
        return core.requestRoute(proposalId, to, value, declaredEconomicExposure, data, isDelCall);
    }

    function executeConstitutionalTest(address testTarget) external {
        (bool success,) = testTarget.call(abi.encodeWithSignature("increment()"));
        require(success, "CONSTITUTIONAL_TEST_TARGET_FAILED");
    }
}
