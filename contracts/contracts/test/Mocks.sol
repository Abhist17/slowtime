// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SlowtimeExchange} from "../SlowtimeExchange.sol";

contract MockToken {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory n, string memory s, uint8 d) {
        name = n;
        symbol = s;
        decimals = d;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "bal");
        require(allowance[from][msg.sender] >= amount, "allow");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @dev Local stand-in: records schedule requests instead of calling the 0x16b system contract.
contract SlowtimeExchangeHarness is SlowtimeExchange {
    uint256[] public scheduledTicks;
    bool public scheduleWorks = true;

    constructor(address b, address q, uint256 unit, uint256 secs, uint16 fee, uint256 clockFee_)
        SlowtimeExchange(b, q, unit, secs, fee, clockFee_, 3_500_000)
    {}

    function setScheduleWorks(bool v) external {
        scheduleWorks = v;
    }

    function scheduledCount() external view returns (uint256) {
        return scheduledTicks.length;
    }

    function _scheduleTick(uint256 at) internal override returns (bool, address, uint256) {
        if (!scheduleWorks) return (false, address(0), 0);
        scheduledTicks.push(at);
        return (true, address(uint160(0x5c4e)), at);
    }
}
