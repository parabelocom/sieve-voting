// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

// TEST INFRASTRUCTURE ONLY. Not part of the Sieve Voting mechanism.
contract TestTarget {
    uint256 public counter;

    event CounterIncremented(uint256 oldValue, uint256 newValue);

    error DeliberateFailure();

    function increment() external {
        uint256 oldValue = counter;
        counter = oldValue + 1;
        emit CounterIncremented(oldValue, counter);
    }

    function incrementBy(uint256 amount) external {
        uint256 oldValue = counter;
        counter = oldValue + amount;
        emit CounterIncremented(oldValue, counter);
    }

    function deliberateRevert() external pure {
        revert DeliberateFailure();
    }
}
