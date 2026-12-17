// SPDX-License-Identifier: MIT
// Test-only stand-in for Circle's CctpExtension on Arbitrum One (spec "Hyperliquid and Aster in fundkit" v2,
// criterion 7): batchDepositForBurnWithAuth takes the USDC from the caller with its ReceiveWithAuthorization (the caller
// is the authorizer, as in the real contract), requires the two amounts to be equal, "burns" it (sends it to 0xdEaD)
// and emits BatchDepositForBurn with the real event signature. `token()` is the USDC address. `setFailing(true)` makes
// the next deposits revert (for the reverted-receipt test). Tests copy its runtime code onto the real address.
pragma solidity 0.8.30;

interface IUsdcAuth {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;

    function transfer(address to, uint256 amount) external returns (bool);
}

contract MockCctpExtension {
    address public constant token = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;

    struct ReceiveWithAuthorizationData {
        uint256 amount;
        uint256 authValidAfter;
        uint256 authValidBefore;
        bytes32 authNonce;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    struct DepositForBurnWithHookData {
        uint256 amount;
        uint32 destinationDomain;
        bytes32 mintRecipient;
        bytes32 destinationCaller;
        uint256 maxFee;
        uint32 minFinalityThreshold;
        bytes hookData;
    }

    event BatchDepositForBurn(
        uint256 batchCount, uint256 batchSize, address depositor, bytes32 mintRecipient, uint32 destinationDomain
    );

    bool public failing;

    function setFailing(bool value) external {
        failing = value;
    }

    function batchDepositForBurnWithAuth(
        ReceiveWithAuthorizationData calldata receiveWithAuthorizationData,
        DepositForBurnWithHookData calldata depositForBurnData
    ) external {
        require(!failing, "MockCctpExtension: failing");
        require(receiveWithAuthorizationData.amount == depositForBurnData.amount, "MockCctpExtension: amounts");
        IUsdcAuth(token).receiveWithAuthorization(
            msg.sender,
            address(this),
            receiveWithAuthorizationData.amount,
            receiveWithAuthorizationData.authValidAfter,
            receiveWithAuthorizationData.authValidBefore,
            receiveWithAuthorizationData.authNonce,
            receiveWithAuthorizationData.v,
            receiveWithAuthorizationData.r,
            receiveWithAuthorizationData.s
        );
        IUsdcAuth(token).transfer(address(0xdEaD), depositForBurnData.amount);
        emit BatchDepositForBurn(
            1,
            depositForBurnData.amount,
            msg.sender,
            depositForBurnData.mintRecipient,
            depositForBurnData.destinationDomain
        );
    }
}
