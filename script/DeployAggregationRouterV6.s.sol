// SPDX-License-Identifier: MIT

pragma solidity 0.8.23;

import { Script } from "forge-std/Script.sol";
import { IERC20 } from "openzeppelin-contracts/contracts/token/ERC20/IERC20.sol";

import { AggregationRouterV6, IWETH } from "contracts/src/AggregationRouterV6.sol";

// solhint-disable no-console
import { console } from "forge-std/console.sol";

contract DeployAggregationRouterV6 is Script {
    IWETH public constant WETH = IWETH(0xB5a30b0FDc5EA94A52fDc42e3E9760Cb8449Fb37);
    
    function run() external {
        address deployer = vm.envAddress("DEPLOYER_ADDRESS");

        vm.startBroadcast();
        AggregationRouterV6 escrowFactory = new AggregationRouterV6(
            WETH
        );
        vm.stopBroadcast();

        console.log("DeployAggregationRouterV6: ", address(escrowFactory));
    }
}
// solhint-enable no-console
