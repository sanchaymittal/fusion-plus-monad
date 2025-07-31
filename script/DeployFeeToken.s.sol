// SPDX-License-Identifier: MIT

pragma solidity 0.8.23;

import {Script} from 'forge-std/Script.sol';

import {FeeToken} from 'contracts/src/FeeToken.sol';

// solhint-disable no-console
import {console} from 'forge-std/console.sol';

contract DeployFeeToken is Script {
    function run() external {
        vm.startBroadcast();
        FeeToken feeToken = new FeeToken();
        vm.stopBroadcast();

        console.log('FeeToken: ', address(feeToken));
    }
}
// solhint-enable no-console
