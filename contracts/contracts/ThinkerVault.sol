// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Min} from "./hedera/IERC20Min.sol";

interface IERC20Approve {
    function approve(address spender, uint256 amount) external returns (bool);
}

interface ISlowtimeExchange {
    function base() external view returns (IERC20Min);
    function quote() external view returns (IERC20Min);
    function BASE_UNIT() external view returns (uint256);
    function deposit(uint256 baseAmount, uint256 quoteAmount) external;
    function withdraw(uint256 baseAmount, uint256 quoteAmount) external;
    function placeOrder(bool isBuy, uint128 price, uint128 qty) external payable returns (uint256 batchId, uint256 index);
    function cancelOrder(uint256 batchId, uint256 index) external;
}

/// @title ThinkerVault
/// @notice Holds an AI agent's trading funds on Slowtime and enforces its risk limits on-chain, so the
///         limits hold even if the agent's code, its prompt or its key is compromised.
///
///         Two keys:
///           - owner (a human): funds and withdraws, sets limits, rotates the agent, pauses, and
///             approves or rejects held orders.
///           - agent (the Thinker's hot key): may only submit and cancel Slowtime orders. It can never
///             withdraw, move funds anywhere else or change a limit.
///
///         Every order the agent submits is checked here before it reaches the exchange:
///           1. qty <= maxQty, and notional <= maxNotional            (per order)
///           2. notional + today's placed notional <= dailyNotional   (per UTC day)
///           3. notional > approvalAbove: not sent; held until the owner approves it (within
///              holdSeconds) or rejects it.
///         A breach reverts with the rule's name, so nothing reaches the exchange.
///         Notional = qty * price / BASE_UNIT, in quote smallest units, the exchange's own formula.
///
///         The off-chain guardrail in agents/src/policy.ts runs first and checks more (price versus fair
///         value, confidence, data spend); this contract is the backstop that cannot be prompted away.
contract ThinkerVault {
    ISlowtimeExchange public immutable exchange;
    IERC20Min public immutable base;
    IERC20Min public immutable quote;
    uint256 public immutable BASE_UNIT;

    address public owner;
    address public agent;
    bool public paused;

    uint256 public maxQty; // base smallest units, per order
    uint256 public maxNotional; // quote smallest units, per order
    uint256 public dailyNotional; // quote smallest units, per UTC day (placed orders)
    uint256 public approvalAbove; // quote smallest units: larger orders wait for the owner
    uint256 public holdSeconds; // a held order expires after this

    uint256 public day; // block.timestamp / 1 days of the last placed order
    uint256 public spentToday; // notional placed on `day`

    struct Held {
        bool isBuy;
        uint128 price;
        uint128 qty;
        uint64 expires;
        uint8 state; // 1 held, 2 approved, 3 rejected
        uint96 fee; // the clock fee the agent sent, kept for the approval
    }
    Held[] public held;

    event Submitted(uint256 indexed batchId, uint256 index, bool isBuy, uint128 price, uint128 qty, uint256 notional, uint256 spentToday);
    event OrderHeld(uint256 indexed id, bool isBuy, uint128 price, uint128 qty, uint256 notional, uint64 expires);
    event HeldApproved(uint256 indexed id, uint256 indexed batchId, uint256 index);
    event HeldRejected(uint256 indexed id);
    event Cancelled(uint256 indexed batchId, uint256 index);
    event LimitsSet(uint256 maxQty, uint256 maxNotional, uint256 dailyNotional, uint256 approvalAbove, uint256 holdSeconds);
    event AgentSet(address agent);
    event PausedSet(bool paused);
    event Funded(uint256 baseAmount, uint256 quoteAmount);
    event Withdrawn(address to, uint256 baseAmount, uint256 quoteAmount);

    error NotOwner();
    error NotAgent();
    error IsPaused();
    error OverMaxQty(uint256 qty, uint256 max);
    error OverMaxNotional(uint256 notional, uint256 max);
    error OverDailyCap(uint256 wouldBe, uint256 cap);
    error NotHeld(uint256 id);
    error HoldExpired(uint256 id);
    error BadLimits();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    constructor(
        ISlowtimeExchange exchange_,
        address agent_,
        uint256 maxQty_,
        uint256 maxNotional_,
        uint256 dailyNotional_,
        uint256 approvalAbove_,
        uint256 holdSeconds_
    ) {
        exchange = exchange_;
        base = exchange_.base();
        quote = exchange_.quote();
        BASE_UNIT = exchange_.BASE_UNIT();
        owner = msg.sender;
        agent = agent_;
        emit AgentSet(agent_);
        _setLimits(maxQty_, maxNotional_, dailyNotional_, approvalAbove_, holdSeconds_);
    }

    // ------------------------------------------------------------------ views
    function notionalOf(uint128 price, uint128 qty) public view returns (uint256) {
        return (uint256(qty) * price) / BASE_UNIT;
    }

    /// @notice Notional already placed today (0 if the last order was on an earlier UTC day).
    function spentTodayNow() public view returns (uint256) {
        return block.timestamp / 1 days == day ? spentToday : 0;
    }

    function heldCount() external view returns (uint256) {
        return held.length;
    }

    /// @notice What would happen to this order right now: 0 send, 1 hold for approval, or revert with the rule.
    function check(uint128 price, uint128 qty) public view returns (uint8 outcome, uint256 notional) {
        if (paused) revert IsPaused();
        notional = notionalOf(price, qty);
        if (qty > maxQty) revert OverMaxQty(qty, maxQty);
        if (notional > maxNotional) revert OverMaxNotional(notional, maxNotional);
        uint256 wouldBe = spentTodayNow() + notional;
        if (wouldBe > dailyNotional) revert OverDailyCap(wouldBe, dailyNotional);
        outcome = notional > approvalAbove ? 1 : 0;
    }

    // ------------------------------------------------------------------ agent
    /// @notice Submit a limit order for the open Slowtime batch. Value pays the exchange's clock fee.
    /// @return placed true if sent to the exchange, false if held for the owner
    /// @return idOrBatch the exchange batch id if placed, else the held order's id
    /// @return index the order's index in its batch (0 if held)
    function submit(bool isBuy, uint128 price, uint128 qty)
        external
        payable
        onlyAgent
        returns (bool placed, uint256 idOrBatch, uint256 index)
    {
        (uint8 outcome, uint256 notional) = check(price, qty);
        if (outcome == 1) {
            uint64 expires = uint64(block.timestamp + holdSeconds);
            held.push(Held({isBuy: isBuy, price: price, qty: qty, expires: expires, state: 1, fee: uint96(msg.value)}));
            emit OrderHeld(held.length - 1, isBuy, price, qty, notional, expires);
            return (false, held.length - 1, 0);
        }
        (idOrBatch, index) = _place(isBuy, price, qty, notional, msg.value);
        placed = true;
    }

    /// @notice Cancel one of the vault's orders while its batch is open.
    function cancel(uint256 batchId, uint256 index) external {
        if (msg.sender != agent && msg.sender != owner) revert NotAgent();
        exchange.cancelOrder(batchId, index);
        emit Cancelled(batchId, index);
    }

    // ------------------------------------------------------------------ owner
    /// @notice Send a held order to the open batch. The per-order and daily limits are checked again now.
    ///         The clock fee the agent sent with it is used, plus any value sent here.
    function approve(uint256 id) external payable onlyOwner returns (uint256 batchId, uint256 index) {
        Held storage h = _heldOrRevert(id);
        if (block.timestamp > h.expires) revert HoldExpired(id);
        h.state = 2;
        (, uint256 notional) = check(h.price, h.qty);
        (batchId, index) = _place(h.isBuy, h.price, h.qty, notional, msg.value + h.fee);
        emit HeldApproved(id, batchId, index);
    }

    function reject(uint256 id) external onlyOwner {
        _heldOrRevert(id).state = 3;
        emit HeldRejected(id);
    }

    /// @notice HBAR left behind by rejected or expired holds goes back to the owner.
    function sweep() external onlyOwner {
        (bool ok, ) = owner.call{value: address(this).balance}("");
        if (!ok) revert TransferFailed();
    }

    function setLimits(uint256 maxQty_, uint256 maxNotional_, uint256 dailyNotional_, uint256 approvalAbove_, uint256 holdSeconds_)
        external
        onlyOwner
    {
        _setLimits(maxQty_, maxNotional_, dailyNotional_, approvalAbove_, holdSeconds_);
    }

    function setAgent(address agent_) external onlyOwner {
        agent = agent_;
        emit AgentSet(agent_);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    function transferOwnership(address to) external onlyOwner {
        owner = to;
    }

    /// @notice Pull tokens from the owner and deposit them on the exchange for the agent to trade.
    function fund(uint256 baseAmount, uint256 quoteAmount) external onlyOwner {
        if (baseAmount > 0) {
            if (!base.transferFrom(msg.sender, address(this), baseAmount)) revert TransferFailed();
            if (!IERC20Approve(address(base)).approve(address(exchange), baseAmount)) revert TransferFailed();
        }
        if (quoteAmount > 0) {
            if (!quote.transferFrom(msg.sender, address(this), quoteAmount)) revert TransferFailed();
            if (!IERC20Approve(address(quote)).approve(address(exchange), quoteAmount)) revert TransferFailed();
        }
        exchange.deposit(baseAmount, quoteAmount);
        emit Funded(baseAmount, quoteAmount);
    }

    /// @notice Only the owner can take funds out, and only to the owner.
    function withdraw(uint256 baseAmount, uint256 quoteAmount) external onlyOwner {
        exchange.withdraw(baseAmount, quoteAmount);
        if (baseAmount > 0 && !base.transfer(owner, baseAmount)) revert TransferFailed();
        if (quoteAmount > 0 && !quote.transfer(owner, quoteAmount)) revert TransferFailed();
        emit Withdrawn(owner, baseAmount, quoteAmount);
    }

    // ------------------------------------------------------------------ internal
    function _place(bool isBuy, uint128 price, uint128 qty, uint256 notional, uint256 value)
        internal
        returns (uint256 batchId, uint256 index)
    {
        uint256 today = block.timestamp / 1 days;
        if (today != day) {
            day = today;
            spentToday = 0;
        }
        spentToday += notional; // cancels don't give it back: the cap counts what the agent tried
        (batchId, index) = exchange.placeOrder{value: value}(isBuy, price, qty);
        emit Submitted(batchId, index, isBuy, price, qty, notional, spentToday);
    }

    function _heldOrRevert(uint256 id) internal view returns (Held storage h) {
        if (id >= held.length || held[id].state != 1) revert NotHeld(id);
        h = held[id];
    }

    function _setLimits(uint256 maxQty_, uint256 maxNotional_, uint256 dailyNotional_, uint256 approvalAbove_, uint256 holdSeconds_)
        internal
    {
        if (maxNotional_ > dailyNotional_ || approvalAbove_ > maxNotional_) revert BadLimits();
        maxQty = maxQty_;
        maxNotional = maxNotional_;
        dailyNotional = dailyNotional_;
        approvalAbove = approvalAbove_;
        holdSeconds = holdSeconds_;
        emit LimitsSet(maxQty_, maxNotional_, dailyNotional_, approvalAbove_, holdSeconds_);
    }
}
