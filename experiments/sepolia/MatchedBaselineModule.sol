// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Module} from "@gnosis-guild/zodiac-core/contracts/core/Module.sol";
import {Operation} from "@gnosis-guild/zodiac-core/contracts/core/Operation.sol";

// TEST INFRASTRUCTURE ONLY. It intentionally omits Sieve authorization.
contract MatchedBaselineModule is Module {
    address public controller;

    error NotController();
    error InvalidConfiguration();
    error AvatarExecutionFailed();

    constructor(address owner_, address avatar_, address target_, address controller_) {
        setUp(abi.encode(owner_, avatar_, target_, controller_));
    }

    function setUp(bytes memory initParams) public override initializer {
        (address owner_, address avatar_, address target_, address controller_) =
            abi.decode(initParams, (address, address, address, address));
        if (owner_ == address(0) || avatar_ == address(0) || target_ == address(0) || controller_ == address(0)) {
            revert InvalidConfiguration();
        }
        avatar = avatar_;
        target = target_;
        controller = controller_;
        _transferOwnership(owner_);
    }

    function executeBaseline(address to, uint256 value, bytes calldata data, bool isDelCall)
        external
        returns (bytes memory returnData)
    {
        if (msg.sender != controller) revert NotController();
        (bool success, bytes memory result) = execAndReturnData(
            to, value, data, isDelCall ? Operation.DelegateCall : Operation.Call
        );
        if (!success) revert AvatarExecutionFailed();
        return result;
    }
}
