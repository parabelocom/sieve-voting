// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

// TEST INFRASTRUCTURE ONLY. This harness exercises the composition edge where
// every sieve lacks evidence; it is not part of Sieve Voting.
import {SieveVoting, IGovernorMinimal, SieveOut} from "../../contracts/core/SieveVoting.sol";

contract AllUnknownSieveVotingHarness is SieveVoting {
    constructor(address authority, IGovernorMinimal gov) SieveVoting(authority, gov) {}

    function sieveCapAge(uint256) public pure override returns (SieveOut memory) { return _unknown(); }
    function sieveConcentration(uint256) public pure override returns (SieveOut memory) { return _unknown(); }
    function sieveParticipation(uint256) public pure override returns (SieveOut memory) { return _unknown(); }
    function sieveRisk(uint256) public pure override returns (SieveOut memory) { return _unknown(); }
    function sieveSafety(bytes calldata, bool) public pure override returns (SieveOut memory) { return _unknown(); }
    function sieveConstitutional(address) public pure override returns (SieveOut memory) { return _unknown(); }
}
