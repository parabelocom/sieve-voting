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

import {Module} from "@gnosis-guild/zodiac-core/contracts/core/Module.sol";
import {Operation} from "@gnosis-guild/zodiac-core/contracts/core/Operation.sol";

interface ISieveVoting {
    function authorizeExecution(
        uint256 proposalId,
        address to,
        uint256 value,
        uint256 declaredEconomicExposure,
        bytes calldata data,
        bool isDelCall
    ) external returns (bytes32 id);
}

contract SieveVotingZodiacModule is Module {
    ISieveVoting public immutable sieveVoting;
    address public controller;

    event ControllerChanged(address indexed oldController, address indexed newController);

    error NotController();
    error InvalidController();
    error InvalidConfiguration();
    error AvatarExecutionFailed();

    constructor(
        address owner_,
        address avatar_,
        address target_,
        address controller_,
        ISieveVoting sieveVoting_
    ) {
        if (address(sieveVoting_) == address(0)) revert InvalidConfiguration();
        sieveVoting = sieveVoting_;
        setUp(abi.encode(owner_, avatar_, target_, controller_));
    }

    function setUp(bytes memory initParams) public override initializer {
        (address owner_, address avatar_, address target_, address controller_) =
            abi.decode(initParams, (address, address, address, address));
        if (controller_ == address(0)) revert InvalidController();
        if (owner_ == address(0) || avatar_ == address(0) || target_ == address(0)) {
            revert InvalidConfiguration();
        }

        avatar = avatar_;
        target = target_;
        controller = controller_;
        _transferOwnership(owner_);
    }

    modifier onlyController() {
        if (msg.sender != controller) revert NotController();
        _;
    }

    function setController(address newController) external onlyOwner {
        if (newController == address(0)) revert InvalidController();
        address old = controller;
        controller = newController;
        emit ControllerChanged(old, newController);
    }

    function executeViaSieve(
        uint256 proposalId,
        address to,
        uint256 value,
        uint256 declaredEconomicExposure,
        bytes calldata data,
        bool isDelCall
    ) external onlyController returns (bytes memory returnData) {
        sieveVoting.authorizeExecution(
            proposalId,
            to,
            value,
            declaredEconomicExposure,
            data,
            isDelCall
        );

        (bool success, bytes memory result) = execAndReturnData(
            to,
            value,
            data,
            isDelCall ? Operation.DelegateCall : Operation.Call
        );

        // Reverting here rolls back the route-consumption state written by
        // authorizeExecution() in the same transaction.
        if (!success) revert AvatarExecutionFailed();
        return result;
    }
}
