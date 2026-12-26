// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title MockIntentSettlementRouter
/// @notice Minimal BSC Testnet (chainId 97) settlement adapter for VeilDesk.
///         Bridges the honest Testnet vs Mainnet split: NEAR Intents 1Click operates
///         ephemeral deposit addresses on BSC Mainnet (56), whereas BSC Testnet (97)
///         can whitelist this single settlement router in ConfidentialIntentGuard.
contract MockIntentSettlementRouter {
    mapping(bytes32 => uint256) public settledAmounts;
    uint256 public totalSettledWei;

    event FundsReceived(address indexed sender, uint256 amountWei, uint256 timestamp);
    event TestnetIntentSettled(
        bytes32 indexed intentId,
        address indexed caller,
        uint256 amountWei,
        uint256 timestamp
    );

    receive() external payable {
        totalSettledWei += msg.value;
        emit FundsReceived(msg.sender, msg.value, block.timestamp);
    }

    function settleIntent(bytes32 intentId) external payable {
        settledAmounts[intentId] += msg.value;
        totalSettledWei += msg.value;
        emit TestnetIntentSettled(intentId, msg.sender, msg.value, block.timestamp);
    }
}
