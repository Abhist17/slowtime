// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Min} from "./hedera/IERC20Min.sol";
import {IHederaScheduleService} from "./hedera/IHederaScheduleService.sol";

/// @title SlowtimeExchange
/// @notice A frequent batch auction for one token pair. Every order that lands in the same
///         BATCH_SECONDS window (by Hedera consensus timestamp) is treated as simultaneous and
///         clears at ONE uniform price. Speed inside a batch buys nothing.
/// @dev    "Belltower" is the self-scheduling clock: after a batch closes, the contract asks the
///         Hedera Schedule Service (HIP-1215, system contract 0x16b) to call tick() at the end of
///         the next batch that has orders. No keeper bot. tick() is also open to anyone as a
///         fallback, so the market cannot stall if a scheduled call fails.
///
///         Units:
///           - qty   : base token smallest units (e.g. sHBAR, 8 decimals)
///           - price : quote smallest units per ONE WHOLE base token (BASE_UNIT base units)
///           - notional(qty, price) = qty * price / BASE_UNIT  (quote smallest units)
///         Orders live for exactly one batch (immediate-or-cancel per batch). Agents re-quote.
contract SlowtimeExchange {
    // ------------------------------------------------------------------ constants & config
    address internal constant HSS = address(0x16b);
    int64 internal constant HEDERA_SUCCESS = 22;
    /// @dev Scheduled calls are charged for their whole gas limit (~1.7 HBAR per 2M gas on testnet,
    ///      measured by another team), so a tick clears ONE batch and a batch holds at most 32 orders.
    uint256 public constant MAX_ORDERS_PER_BATCH = 32;
    uint256 public constant MAX_BATCHES_PER_TICK = 1;
    /// @dev block.timestamp inside a scheduled call can read ~2 s BEFORE the schedule's expiry second
    ///      (it is the record-file start time). Ring the bell BELL_DELAY s after the batch closes, and
    ///      treat a schedule as consumed once we are within CLOCK_SLACK of it.
    uint256 public constant BELL_DELAY = 3;
    uint256 public constant CLOCK_SLACK = 5;
    uint256 public constant BPS = 10_000;

    IERC20Min public immutable base;
    IERC20Min public immutable quote;
    uint256 public immutable BASE_UNIT;
    uint256 public immutable BATCH_SECONDS;
    uint256 public immutable GENESIS;

    address public owner;
    uint16 public feeBps; // charged on notional, each side
    uint256 public clockFee; // native value each order pays toward the scheduled-call gas
    uint256 public scheduledGasLimit;

    // ------------------------------------------------------------------ state
    struct Order {
        address trader;
        bool isBuy;
        bool cancelled;
        uint128 price; // limit
        uint128 qty;
        uint256 locked; // base units (sell) or quote units (buy) locked for this order
    }

    struct BatchResult {
        bool cleared;
        uint128 price;
        uint128 volume;
        uint32 orders;
    }

    mapping(address => uint256) public freeBase;
    mapping(address => uint256) public freeQuote;
    uint256 public feesQuote; // fees + rounding dust, owned by the venue
    uint256 private _accCost; // scratch: quote paid by buyers in the batch being cleared
    uint256 private _accProceeds; // scratch: quote owed to sellers in the batch being cleared

    mapping(uint256 => Order[]) internal _orders;
    mapping(uint256 => BatchResult) public results;

    uint256[] internal _pending; // batch ids with orders, ascending
    uint256 public pendingHead;
    uint256 public scheduledFor; // epoch second of the outstanding scheduled tick (0 = none)

    // ------------------------------------------------------------------ events
    event Deposited(address indexed trader, uint256 baseAmount, uint256 quoteAmount);
    event Withdrawn(address indexed trader, uint256 baseAmount, uint256 quoteAmount);
    event OrderPlaced(uint256 indexed batchId, uint256 index, address indexed trader, bool isBuy, uint128 price, uint128 qty);
    event OrderCancelled(uint256 indexed batchId, uint256 index, address indexed trader);
    event Fill(uint256 indexed batchId, uint256 index, address indexed trader, bool isBuy, uint128 filled, uint128 price);
    event BatchCleared(uint256 indexed batchId, uint128 price, uint128 volume, uint32 orders);
    event TickScheduled(uint256 forSecond, address schedule);
    event TickScheduleFailed(uint256 forSecond);
    event Ticked(uint256 atSecond, uint256 batchesCleared, address caller);

    // ------------------------------------------------------------------ errors
    error NotOwner();
    error ZeroAmount();
    error BadPrice();
    error InsufficientBalance();
    error BatchFull();
    error ClockFeeTooLow();
    error NotYourOrder();
    error BatchClosed();
    error TransferFailed();

    constructor(
        address base_,
        address quote_,
        uint256 baseUnit_,
        uint256 batchSeconds_,
        uint16 feeBps_,
        uint256 clockFee_,
        uint256 scheduledGasLimit_
    ) {
        require(batchSeconds_ > 0 && baseUnit_ > 0 && feeBps_ <= 100, "config");
        base = IERC20Min(base_);
        quote = IERC20Min(quote_);
        BASE_UNIT = baseUnit_;
        BATCH_SECONDS = batchSeconds_;
        GENESIS = block.timestamp;
        owner = msg.sender;
        feeBps = feeBps_;
        clockFee = clockFee_;
        scheduledGasLimit = scheduledGasLimit_;
    }

    receive() external payable {} // HBAR top-ups for the clock

    // ------------------------------------------------------------------ views
    function batchIdAt(uint256 t) public view returns (uint256) {
        return (t - GENESIS) / BATCH_SECONDS;
    }

    function currentBatch() public view returns (uint256) {
        return batchIdAt(block.timestamp);
    }

    function batchEnd(uint256 batchId) public view returns (uint256) {
        return GENESIS + (batchId + 1) * BATCH_SECONDS;
    }

    function ordersIn(uint256 batchId) external view returns (Order[] memory) {
        return _orders[batchId];
    }

    function pendingCount() external view returns (uint256) {
        return _pending.length - pendingHead;
    }

    // ------------------------------------------------------------------ balances
    function deposit(uint256 baseAmount, uint256 quoteAmount) external {
        if (baseAmount == 0 && quoteAmount == 0) revert ZeroAmount();
        if (baseAmount > 0) {
            _pull(base, baseAmount);
            freeBase[msg.sender] += baseAmount;
        }
        if (quoteAmount > 0) {
            _pull(quote, quoteAmount);
            freeQuote[msg.sender] += quoteAmount;
        }
        emit Deposited(msg.sender, baseAmount, quoteAmount);
    }

    function withdraw(uint256 baseAmount, uint256 quoteAmount) external {
        if (baseAmount > freeBase[msg.sender] || quoteAmount > freeQuote[msg.sender]) revert InsufficientBalance();
        freeBase[msg.sender] -= baseAmount;
        freeQuote[msg.sender] -= quoteAmount;
        if (baseAmount > 0) _push(base, msg.sender, baseAmount);
        if (quoteAmount > 0) _push(quote, msg.sender, quoteAmount);
        emit Withdrawn(msg.sender, baseAmount, quoteAmount);
    }

    // ------------------------------------------------------------------ orders
    /// @notice Place a limit order in the batch that is open right now.
    function placeOrder(bool isBuy, uint128 price, uint128 qty) external payable returns (uint256 batchId, uint256 index) {
        if (qty == 0) revert ZeroAmount();
        if (price == 0) revert BadPrice();
        if (msg.value < clockFee) revert ClockFeeTooLow();

        // Settle anything already due first, so pending batches never pile up behind a stalled clock.
        _clearDue();

        batchId = currentBatch();
        Order[] storage book = _orders[batchId];
        if (book.length >= MAX_ORDERS_PER_BATCH) revert BatchFull();

        uint256 lock;
        if (isBuy) {
            uint256 notional = _ceilDiv(uint256(qty) * price, BASE_UNIT);
            lock = notional + _ceilDiv(notional * feeBps, BPS);
            if (freeQuote[msg.sender] < lock) revert InsufficientBalance();
            freeQuote[msg.sender] -= lock;
        } else {
            lock = qty;
            if (freeBase[msg.sender] < lock) revert InsufficientBalance();
            freeBase[msg.sender] -= lock;
        }

        if (book.length == 0) _pending.push(batchId);
        index = book.length;
        book.push(Order({trader: msg.sender, isBuy: isBuy, cancelled: false, price: price, qty: qty, locked: lock}));
        emit OrderPlaced(batchId, index, msg.sender, isBuy, price, qty);

        _ensureBell(batchEnd(batchId));
    }

    /// @notice Cancel while the batch is still open. Cancels and new orders in the same batch
    ///         are simultaneous, so a maker can always pull a stale quote before a sniper hits it.
    function cancelOrder(uint256 batchId, uint256 index) external {
        if (batchId != currentBatch()) revert BatchClosed();
        Order storage o = _orders[batchId][index];
        if (o.trader != msg.sender) revert NotYourOrder();
        if (o.cancelled) return;
        o.cancelled = true;
        _unlock(o);
        emit OrderCancelled(batchId, index, msg.sender);
    }

    // ------------------------------------------------------------------ Belltower (the clock)
    /// @notice Clears every closed batch that has orders, then books the next tick if needed.
    ///         Called by the Hedera Schedule Service; open to anyone as a fallback.
    function tick() external {
        if (scheduledFor != 0 && block.timestamp + CLOCK_SLACK >= scheduledFor) scheduledFor = 0;
        uint256 n = _clearDue();
        emit Ticked(block.timestamp, n, msg.sender);
        if (pendingHead < _pending.length) {
            _ensureBell(batchEnd(_pending[pendingHead]));
        }
    }

    /// @notice True if an order placed now would also book the clock (~1.4M extra gas on Hedera,
    ///         which eth_estimateGas under-reports). Agents use it to pick their gas limit.
    function needsBell() external view returns (bool) {
        uint256 at = batchEnd(currentBatch()) + BELL_DELAY;
        return !(scheduledFor != 0 && scheduledFor <= at && scheduledFor > block.timestamp);
    }

    function _clearDue() internal returns (uint256 n) {
        uint256 open = currentBatch();
        while (pendingHead < _pending.length && n < MAX_BATCHES_PER_TICK) {
            uint256 b = _pending[pendingHead];
            if (b >= open) break;
            _clear(b);
            pendingHead++;
            n++;
        }
    }

    /// @dev Make sure a tick is booked for `at` (or earlier). One outstanding schedule at a time.
    function _ensureBell(uint256 batchCloses) internal {
        uint256 at = batchCloses + BELL_DELAY;
        if (at <= block.timestamp) at = block.timestamp + BELL_DELAY; // backlog or early tick: ring again soon
        if (scheduledFor != 0 && scheduledFor <= at && scheduledFor > block.timestamp) return;
        (bool ok, address schedule, uint256 when) = _scheduleTick(at);
        if (ok) {
            scheduledFor = when;
            emit TickScheduled(when, schedule);
        } else {
            emit TickScheduleFailed(at);
        }
    }

    /// @dev HIP-1215: schedule tick() on this contract. The calls do not revert on failure; they
    ///      return a response code, so we check capacity and retry the next few seconds.
    ///      Overridden in tests (the system contract does not exist on a local chain).
    function _scheduleTick(uint256 at) internal virtual returns (bool ok, address schedule, uint256 when) {
        bytes memory callData = abi.encodeCall(this.tick, ());
        for (uint256 i = 0; i < 5; i++) {
            uint256 t = at + i;
            (bool s1, bytes memory r1) =
                HSS.staticcall(abi.encodeCall(IHederaScheduleService.hasScheduleCapacity, (t, scheduledGasLimit)));
            if (s1 && r1.length >= 32 && !abi.decode(r1, (bool))) continue;
            (bool s2, bytes memory r2) = HSS.call(
                abi.encodeCall(IHederaScheduleService.scheduleCall, (address(this), t, scheduledGasLimit, uint64(0), callData))
            );
            if (s2 && r2.length >= 64) {
                (int64 rc, address sa) = abi.decode(r2, (int64, address));
                if (rc == HEDERA_SUCCESS) return (true, sa, t);
            }
        }
        return (false, address(0), 0);
    }

    // ------------------------------------------------------------------ clearing
    function _clear(uint256 batchId) internal {
        Order[] storage book = _orders[batchId];
        uint256 n = book.length;

        (uint256 price, uint256 volume) = _clearingPrice(book, n);
        if (volume > 0) {
            _accCost = 0;
            _accProceeds = 0;
            _allocate(book, n, true, price, volume, batchId);
            _allocate(book, n, false, price, volume, batchId);
            // Buyers paid ceil, sellers got floor: the difference is rounding dust kept by the venue.
            feesQuote += _accCost - _accProceeds;
        }
        // Everything not filled (or not eligible) is refunded. Fills were applied inside _allocate.
        for (uint256 i = 0; i < n; i++) {
            Order storage o = book[i];
            if (!o.cancelled && o.locked > 0) _unlock(o);
        }
        results[batchId] = BatchResult({cleared: true, price: uint128(price), volume: uint128(volume), orders: uint32(n)});
        emit BatchCleared(batchId, uint128(price), uint128(volume), uint32(n));
    }

    function _demand(Order[] storage book, uint256 n, uint256 p) internal view returns (uint256 d, uint256 s) {
        for (uint256 i = 0; i < n; i++) {
            Order storage o = book[i];
            if (o.cancelled) continue;
            if (o.isBuy) {
                if (o.price >= p) d += o.qty;
            } else {
                if (o.price <= p) s += o.qty;
            }
        }
    }

    /// @dev Price that maximises matched volume; ties broken by smallest imbalance, then the
    ///      midpoint of the tied range (if the midpoint keeps the same volume), else the lowest.
    function _clearingPrice(Order[] storage book, uint256 n) internal view returns (uint256 price, uint256 volume) {
        uint256 bestImb = type(uint256).max;
        uint256 lo;
        uint256 hi;
        for (uint256 i = 0; i < n; i++) {
            Order storage c = book[i];
            if (c.cancelled) continue;
            uint256 p = c.price;
            (uint256 d, uint256 s) = _demand(book, n, p);
            uint256 v = d < s ? d : s;
            if (v == 0) continue;
            uint256 imb = d > s ? d - s : s - d;
            if (v > volume || (v == volume && imb < bestImb)) {
                volume = v;
                bestImb = imb;
                lo = p;
                hi = p;
            } else if (v == volume && imb == bestImb) {
                if (p < lo) lo = p;
                if (p > hi) hi = p;
            }
        }
        if (volume == 0) return (0, 0);
        price = lo;
        if (hi > lo) {
            uint256 mid = (lo + hi) / 2;
            (uint256 d, uint256 s) = _demand(book, n, mid);
            if ((d < s ? d : s) == volume) price = mid;
        }
    }

    /// @dev Fill one side up to `volume`: better prices first, pro rata inside the marginal level.
    function _allocate(Order[] storage book, uint256 n, bool buys, uint256 price, uint256 volume, uint256 batchId) internal {
        uint256 remaining = volume;
        uint256 level = buys ? type(uint256).max : 0;
        bool first = true;
        while (remaining > 0) {
            // next best level strictly beyond the previous one
            bool found;
            uint256 next = buys ? 0 : type(uint256).max;
            for (uint256 i = 0; i < n; i++) {
                Order storage o = book[i];
                if (o.cancelled || o.isBuy != buys) continue;
                uint256 p = o.price;
                if (buys) {
                    if (p < price || (!first && p >= level)) continue;
                    if (!found || p > next) next = p;
                } else {
                    if (p > price || (!first && p <= level)) continue;
                    if (!found || p < next) next = p;
                }
                found = true;
            }
            if (!found) break;
            level = next;
            first = false;

            uint256 levelQty;
            for (uint256 i = 0; i < n; i++) {
                Order storage o = book[i];
                if (!o.cancelled && o.isBuy == buys && o.price == level) levelQty += o.qty;
            }

            if (levelQty <= remaining) {
                for (uint256 i = 0; i < n; i++) {
                    Order storage o = book[i];
                    if (!o.cancelled && o.isBuy == buys && o.price == level) _fill(o, i, o.qty, price, batchId);
                }
                remaining -= levelQty;
            } else {
                // pro rata, dust to the earliest orders at this level (one unit each)
                uint256 allocated;
                uint256 cnt;
                uint256[] memory share = new uint256[](n);
                for (uint256 i = 0; i < n; i++) {
                    Order storage o = book[i];
                    if (!o.cancelled && o.isBuy == buys && o.price == level) {
                        share[i] = (uint256(o.qty) * remaining) / levelQty;
                        allocated += share[i];
                        cnt++;
                    }
                }
                uint256 dust = remaining - allocated;
                for (uint256 i = 0; i < n && dust > 0; i++) {
                    Order storage o = book[i];
                    if (!o.cancelled && o.isBuy == buys && o.price == level && share[i] < o.qty) {
                        share[i] += 1;
                        dust--;
                    }
                }
                for (uint256 i = 0; i < n; i++) {
                    if (share[i] > 0) _fill(book[i], i, share[i], price, batchId);
                }
                remaining = 0;
            }
        }
    }

    function _fill(Order storage o, uint256 index, uint256 filled, uint256 price, uint256 batchId) internal {
        if (o.isBuy) {
            // Buyers pay rounded UP, sellers receive rounded DOWN: the venue can never owe more than it holds.
            uint256 cost = _ceilDiv(filled * price, BASE_UNIT);
            uint256 fee = _ceilDiv(cost * feeBps, BPS);
            uint256 spend = cost + fee;
            o.locked -= spend; // reverts on underflow; lock was sized at the limit price
            freeBase[o.trader] += filled;
            feesQuote += fee;
            _accCost += cost;
        } else {
            uint256 proceeds = (filled * price) / BASE_UNIT;
            uint256 fee = (proceeds * feeBps) / BPS;
            o.locked -= filled;
            freeQuote[o.trader] += proceeds - fee;
            feesQuote += fee;
            _accProceeds += proceeds;
        }
        emit Fill(batchId, index, o.trader, o.isBuy, uint128(filled), uint128(price));
    }

    function _unlock(Order storage o) internal {
        uint256 amt = o.locked;
        o.locked = 0;
        if (o.isBuy) freeQuote[o.trader] += amt;
        else freeBase[o.trader] += amt;
    }

    // ------------------------------------------------------------------ admin
    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    function setParams(uint16 feeBps_, uint256 clockFee_, uint256 scheduledGasLimit_) external onlyOwner {
        require(feeBps_ <= 100, "fee");
        feeBps = feeBps_;
        clockFee = clockFee_;
        scheduledGasLimit = scheduledGasLimit_;
    }

    /// @notice HTS tokens must be associated with an account before it can hold them. The HTS
    ///         token facade exposes associate() (HIP-719); call it once per token after deploy.
    ///         Ignored on non-Hedera chains.
    function associateTokens() external onlyOwner returns (bool baseOk, bool quoteOk) {
        (baseOk,) = address(base).call(abi.encodeWithSignature("associate()"));
        (quoteOk,) = address(quote).call(abi.encodeWithSignature("associate()"));
    }

    function withdrawFees(address to, uint256 amount) external onlyOwner {
        require(amount <= feesQuote, "fees");
        feesQuote -= amount;
        _push(quote, to, amount);
    }

    function transferOwnership(address to) external onlyOwner {
        owner = to;
    }

    // ------------------------------------------------------------------ utils
    function _pull(IERC20Min t, uint256 amount) internal {
        if (!t.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
    }

    function _push(IERC20Min t, address to, uint256 amount) internal {
        if (!t.transfer(to, amount)) revert TransferFailed();
    }

    function _ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }
}
