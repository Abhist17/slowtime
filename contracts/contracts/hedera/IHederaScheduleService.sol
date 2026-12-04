// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Minimal HIP-1215 surface of the Hedera Schedule Service system contract at 0x16b.
///      Source: https://docs.hedera.com/evm/hedera-services/system-contracts/schedule-service
///      These functions do not revert on failure: they return a response code (22 = SUCCESS)
///      and a zero schedule address.
interface IHederaScheduleService {
    function scheduleCall(address to, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes memory callData)
        external
        returns (int64 responseCode, address scheduleAddress);

    function hasScheduleCapacity(uint256 expirySecond, uint256 gasLimit) external view returns (bool hasCapacity);
}
