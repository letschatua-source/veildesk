// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ConfidentialIntentGuard
/// @notice Non-custodial agent policy vault for VeilDesk on BNB Chain.
///         Privacy boundary (honest framing):
///         - Guard hides destination asset, recipient, and depositAddress during the
///           PRE-EXECUTION window via salted commitment storage + enforces spend caps,
///           rolling 24h allowance (commit AND execute), TTL expiry, and router whitelist.
///         - NEAR Intents (confidentiality: "basic") breaks cross-chain recipient linkage
///           during settlement off-chain.
///         - Nym mixnet hides client IP and network timing metadata across all outbound RPC/API flows.
contract ConfidentialIntentGuard {
    enum IntentStatus {
        NONE,
        COMMITTED,
        EXECUTED,
        CANCELLED
    }

    struct IntentRecord {
        bytes32 commitment;
        uint64 createdAt;
        uint64 executeAfter;
        uint64 expiresAt;
        uint256 amountWei;
        IntentStatus status;
        uint256 spendSlotIndex;
    }

    struct SpendSlot {
        bytes32 intentId;
        uint64 timestamp;
        uint256 amountWei;
        bool active;
    }

    uint256 public constant ROLLING_WINDOW_SEC = 1 days;
    uint256 public constant MAX_COMMIT_HORIZON = 24 hours;
    uint256 public constant MAX_TRANCHE_DELAY_SEC = 24 hours;
    // Matches DEFAULT_AUTO_PRUNE_STEPS so a full queue of expired slots drains in a single tx
    uint256 public constant MAX_ACTIVE_SLOTS = 64;
    uint256 private constant DEFAULT_AUTO_PRUNE_STEPS = 64;

    // Roles
    address public owner;
    address public agent;

    // Policy limits
    uint256 public maxPerIntentWei;
    uint256 public dailyLimitWei;
    uint256 public minTrancheDelaySec;
    bool public enforceRouterWhitelist;
    bool public paused;

    // Optional whitelist for deposit routers (e.g., MockIntentSettlementRouter on BSC Testnet)
    mapping(address => bool) public allowedDepositRouters;

    // Commitment-only intent storage
    mapping(bytes32 => IntentRecord) private _intents;

    // Rolling 24h commit reservation queue (monotonically ordered by block.timestamp)
    SpendSlot[] private _spendSlots;
    uint256 private _spendHead;
    uint256 private _activeRollingSum;
    uint256 public activeSlotCount;

    // Rolling 24h actual execution outflow queue (prevents multi-horizon single-block drains)
    SpendSlot[] private _execSlots;
    uint256 private _execHead;
    uint256 private _activeExecSum;

    // Reentrancy guard state (1 = unlocked, 2 = locked)
    uint256 private _locked = 1;

    // Events (IntentCommitted omits destination chain, asset, recipient, and depositAddress)
    event TreasuryFunded(address indexed sender, uint256 amountWei);
    event PolicyUpdated(
        uint256 maxPerIntentWei,
        uint256 dailyLimitWei,
        uint256 minTrancheDelaySec,
        bool enforceRouterWhitelist
    );
    event AgentUpdated(address indexed previousAgent, address indexed newAgent);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event DepositRouterUpdated(address indexed router, bool allowed);
    event PausedUpdated(bool paused);
    event IntentCommitted(
        bytes32 indexed intentId,
        bytes32 commitment,
        uint256 amountWei,
        uint64 executeAfter,
        uint64 expiresAt
    );
    event IntentExecuted(
        bytes32 indexed intentId,
        address indexed depositAddress,
        uint256 amountWei
    );
    event IntentCancelled(
        bytes32 indexed intentId,
        uint256 amountWei,
        bool budgetRestored
    );
    event EmergencyWithdraw(address indexed to, uint256 amountWei);

    // Custom errors
    error ZeroAddress();
    error ZeroAmount();
    error Unauthorized();
    error ContractPaused();
    error ReentrancyGuardReentrantCall();
    error InvalidPolicyLimits();
    error IntentAlreadyExists(bytes32 intentId);
    error IntentNotFound(bytes32 intentId);
    error IntentNotCommitted(bytes32 intentId, IntentStatus currentStatus);
    error ExceedsPerIntentCap(uint256 amountWei, uint256 maxPerIntentWei);
    error ExceedsDailyLimit(uint256 projectedWei, uint256 dailyLimitWei);
    error MaxActiveSlotsReached(uint256 maxSlots);
    error TrancheDelayTooShort(uint64 executeAfter, uint64 minAllowed);
    error InvalidExpiryWindow(uint64 executeAfter, uint64 expiresAt);
    error CommitHorizonExceeded(uint64 expiresAt, uint64 maxAllowed);
    error TrancheDelayNotElapsed(uint64 currentTimestamp, uint64 executeAfter);
    error IntentExpired(uint64 currentTimestamp, uint64 expiresAt);
    error CommitmentMismatch(bytes32 expected, bytes32 computed);
    error RouterNotWhitelisted(address depositAddress);
    error InsufficientTreasuryBalance(uint256 availableWei, uint256 requiredWei);
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier onlyAgentOrOwner() {
        if (msg.sender != owner && msg.sender != agent) revert Unauthorized();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert ContractPaused();
        _;
    }

    modifier nonReentrant() {
        if (_locked != 1) revert ReentrancyGuardReentrantCall();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(
        address initialOwner,
        address initialAgent,
        uint256 _maxPerIntentWei,
        uint256 _dailyLimitWei,
        uint256 _minTrancheDelaySec,
        bool _enforceRouterWhitelist
    ) payable {
        if (initialOwner == address(0)) revert ZeroAddress();
        if (
            _maxPerIntentWei == 0 ||
            _dailyLimitWei == 0 ||
            _maxPerIntentWei > _dailyLimitWei ||
            _minTrancheDelaySec > MAX_TRANCHE_DELAY_SEC
        ) {
            revert InvalidPolicyLimits();
        }
        owner = initialOwner;
        agent = initialAgent;
        maxPerIntentWei = _maxPerIntentWei;
        dailyLimitWei = _dailyLimitWei;
        minTrancheDelaySec = _minTrancheDelaySec;
        enforceRouterWhitelist = _enforceRouterWhitelist;

        emit OwnershipTransferred(address(0), initialOwner);
        emit AgentUpdated(address(0), initialAgent);
        emit PolicyUpdated(
            _maxPerIntentWei,
            _dailyLimitWei,
            _minTrancheDelaySec,
            _enforceRouterWhitelist
        );
        if (msg.value > 0) {
            emit TreasuryFunded(msg.sender, msg.value);
        }
    }

    receive() external payable {
        emit TreasuryFunded(msg.sender, msg.value);
    }

    function fundTreasury() external payable {
        if (msg.value == 0) revert ZeroAmount();
        emit TreasuryFunded(msg.sender, msg.value);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        address prev = owner;
        owner = newOwner;
        emit OwnershipTransferred(prev, newOwner);
    }

    function setAgent(address newAgent) external onlyOwner {
        address prev = agent;
        agent = newAgent;
        emit AgentUpdated(prev, newAgent);
    }

    function updatePolicy(
        uint256 newMaxPerIntentWei,
        uint256 newDailyLimitWei,
        uint256 newMinTrancheDelaySec,
        bool newEnforceRouterWhitelist
    ) external onlyOwner {
        if (
            newMaxPerIntentWei == 0 ||
            newDailyLimitWei == 0 ||
            newMaxPerIntentWei > newDailyLimitWei ||
            newMinTrancheDelaySec > MAX_TRANCHE_DELAY_SEC
        ) {
            revert InvalidPolicyLimits();
        }
        maxPerIntentWei = newMaxPerIntentWei;
        dailyLimitWei = newDailyLimitWei;
        minTrancheDelaySec = newMinTrancheDelaySec;
        enforceRouterWhitelist = newEnforceRouterWhitelist;

        emit PolicyUpdated(
            newMaxPerIntentWei,
            newDailyLimitWei,
            newMinTrancheDelaySec,
            newEnforceRouterWhitelist
        );
    }

    function setDepositRouter(address router, bool allowed) external onlyOwner {
        if (router == address(0)) revert ZeroAddress();
        allowedDepositRouters[router] = allowed;
        emit DepositRouterUpdated(router, allowed);
    }

    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
        emit PausedUpdated(_paused);
    }

    /// @notice Permissionless bounded maintenance hook to prune expired commit reservation slots.
    function pruneExpiredSlots(uint256 maxSteps) public returns (uint256 pruned) {
        return _pruneSpendSlots(uint64(block.timestamp), maxSteps);
    }

    /// @notice Permissionless bounded maintenance hook to prune expired execution outflow slots.
    function pruneExpiredExecSlots(uint256 maxSteps) public returns (uint256 pruned) {
        return _pruneExecSlots(uint64(block.timestamp), maxSteps);
    }

    /// @notice Commits an opaque commitment hash on-chain binding intentId,
    ///         depositAddress, saltedMetadataHash, amountWei, and salt,
    ///         with explicit execution window [executeAfter, expiresAt).
    function commitIntent(
        bytes32 intentId,
        bytes32 commitment,
        uint256 amountWei,
        uint64 executeAfter,
        uint64 expiresAt
    ) external onlyAgentOrOwner whenNotPaused {
        if (commitment == bytes32(0)) revert CommitmentMismatch(bytes32(0), bytes32(0));
        if (amountWei == 0) revert ZeroAmount();
        if (_intents[intentId].status != IntentStatus.NONE) {
            revert IntentAlreadyExists(intentId);
        }
        if (amountWei > maxPerIntentWei) {
            revert ExceedsPerIntentCap(amountWei, maxPerIntentWei);
        }

        uint64 nowTs = uint64(block.timestamp);
        if (minTrancheDelaySec > 0) {
            uint256 minAllowed = uint256(nowTs) + minTrancheDelaySec;
            if (uint256(executeAfter) < minAllowed) {
                revert TrancheDelayTooShort(executeAfter, uint64(minAllowed));
            }
        }
        if (expiresAt <= executeAfter || expiresAt <= nowTs) {
            revert InvalidExpiryWindow(executeAfter, expiresAt);
        }
        uint256 maxAllowed = uint256(nowTs) + MAX_COMMIT_HORIZON;
        if (uint256(expiresAt) > maxAllowed) {
            revert CommitHorizonExceeded(expiresAt, uint64(maxAllowed));
        }

        _pruneSpendSlots(nowTs, DEFAULT_AUTO_PRUNE_STEPS);
        if (activeSlotCount >= MAX_ACTIVE_SLOTS) {
            revert MaxActiveSlotsReached(MAX_ACTIVE_SLOTS);
        }

        uint256 projected = _activeRollingSum + amountWei;
        if (projected > dailyLimitWei) {
            revert ExceedsDailyLimit(projected, dailyLimitWei);
        }

        uint256 slotIndex = _spendSlots.length;
        _spendSlots.push(
            SpendSlot({
                intentId: intentId,
                timestamp: nowTs,
                amountWei: amountWei,
                active: true
            })
        );
        _activeRollingSum = projected;
        activeSlotCount += 1;

        _intents[intentId] = IntentRecord({
            commitment: commitment,
            createdAt: nowTs,
            executeAfter: executeAfter,
            expiresAt: expiresAt,
            amountWei: amountWei,
            status: IntentStatus.COMMITTED,
            spendSlotIndex: slotIndex
        });

        emit IntentCommitted(intentId, commitment, amountWei, executeAfter, expiresAt);
    }

    /// @notice Executes a committed intent within [executeAfter, expiresAt),
    ///         verifying depositAddress + saltedMetadataHash + salt match the commitment
    ///         and rolling 24h execution outflow stays within dailyLimitWei.
    function executeIntent(
        bytes32 intentId,
        address payable depositAddress,
        bytes32 saltedMetadataHash,
        bytes32 salt
    ) external onlyAgentOrOwner whenNotPaused nonReentrant {
        if (depositAddress == address(0)) revert ZeroAddress();

        IntentRecord storage record = _intents[intentId];
        if (record.status == IntentStatus.NONE) revert IntentNotFound(intentId);
        if (record.status != IntentStatus.COMMITTED) {
            revert IntentNotCommitted(intentId, record.status);
        }

        uint64 nowTs = uint64(block.timestamp);
        if (nowTs < record.executeAfter) {
            revert TrancheDelayNotElapsed(nowTs, record.executeAfter);
        }
        if (nowTs >= record.expiresAt) {
            revert IntentExpired(nowTs, record.expiresAt);
        }

        if (enforceRouterWhitelist && !allowedDepositRouters[depositAddress]) {
            revert RouterNotWhitelisted(depositAddress);
        }

        bytes32 computed = computeCommitment(
            intentId,
            depositAddress,
            saltedMetadataHash,
            record.amountWei,
            salt
        );
        if (computed != record.commitment) {
            revert CommitmentMismatch(record.commitment, computed);
        }

        // Enforce rolling 24h outflow cap at execution time as well (128 covers max 2 adjacent 24h windows)
        _pruneExecSlots(nowTs, DEFAULT_AUTO_PRUNE_STEPS * 2);
        uint256 payout = record.amountWei;
        uint256 projectedOutflow = _activeExecSum + payout;
        if (projectedOutflow > dailyLimitWei) {
            revert ExceedsDailyLimit(projectedOutflow, dailyLimitWei);
        }

        if (address(this).balance < payout) {
            revert InsufficientTreasuryBalance(address(this).balance, payout);
        }

        // Effects BEFORE interaction (CEI pattern)
        record.status = IntentStatus.EXECUTED;
        _execSlots.push(
            SpendSlot({
                intentId: intentId,
                timestamp: nowTs,
                amountWei: payout,
                active: true
            })
        );
        _activeExecSum = projectedOutflow;

        emit IntentExecuted(intentId, depositAddress, payout);

        // External interaction
        (bool ok, ) = depositAddress.call{value: payout}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice Cancels a committed (including expired) intent and restores its rolling 24h
    ///         budget if its reservation slot is still inside the active 24h window.
    ///         Blocked for agent while paused (owner may still cancel while paused).
    function cancelIntent(bytes32 intentId) external onlyAgentOrOwner {
        if (paused && msg.sender != owner) revert ContractPaused();

        IntentRecord storage record = _intents[intentId];
        if (record.status == IntentStatus.NONE) revert IntentNotFound(intentId);
        if (record.status != IntentStatus.COMMITTED) {
            revert IntentNotCommitted(intentId, record.status);
        }

        uint64 nowTs = uint64(block.timestamp);
        _pruneSpendSlots(nowTs, DEFAULT_AUTO_PRUNE_STEPS);

        record.status = IntentStatus.CANCELLED;

        bool restored = false;
        SpendSlot storage slot = _spendSlots[record.spendSlotIndex];
        if (
            slot.active &&
            slot.intentId == intentId &&
            uint256(slot.timestamp) + ROLLING_WINDOW_SEC > uint256(nowTs)
        ) {
            slot.active = false;
            _activeRollingSum -= slot.amountWei;
            activeSlotCount -= 1;
            restored = true;
        }

        _pruneSpendSlots(nowTs, DEFAULT_AUTO_PRUNE_STEPS);

        emit IntentCancelled(intentId, record.amountWei, restored);
    }

    function emergencyWithdraw(address payable to, uint256 amountWei) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amountWei == 0) revert ZeroAmount();
        if (address(this).balance < amountWei) {
            revert InsufficientTreasuryBalance(address(this).balance, amountWei);
        }
        emit EmergencyWithdraw(to, amountWei);
        (bool ok, ) = to.call{value: amountWei}("");
        if (!ok) revert TransferFailed();
    }

    function getIntent(bytes32 intentId) external view returns (IntentRecord memory) {
        return _intents[intentId];
    }

    function spendHead() external view returns (uint256) {
        return _spendHead;
    }

    function execHead() external view returns (uint256) {
        return _execHead;
    }

    function rolling24hSpent() public view returns (uint256) {
        uint256 total = _activeRollingSum;
        uint256 len = _spendSlots.length;
        uint256 nowTs = block.timestamp;
        for (uint256 i = _spendHead; i < len; ++i) {
            SpendSlot storage slot = _spendSlots[i];
            if (uint256(slot.timestamp) + ROLLING_WINDOW_SEC <= nowTs) {
                if (slot.active) {
                    total -= slot.amountWei;
                }
            } else {
                break;
            }
        }
        return total;
    }

    function rolling24hExecuted() public view returns (uint256) {
        uint256 total = _activeExecSum;
        uint256 len = _execSlots.length;
        uint256 nowTs = block.timestamp;
        for (uint256 i = _execHead; i < len; ++i) {
            SpendSlot storage slot = _execSlots[i];
            if (uint256(slot.timestamp) + ROLLING_WINDOW_SEC <= nowTs) {
                if (slot.active) {
                    total -= slot.amountWei;
                }
            } else {
                break;
            }
        }
        return total;
    }

    function remainingDailyAllowance() external view returns (uint256) {
        uint256 spent = rolling24hSpent();
        uint256 exec = rolling24hExecuted();
        uint256 used = spent > exec ? spent : exec;
        if (used >= dailyLimitWei) return 0;
        return dailyLimitWei - used;
    }

    function computeCommitment(
        bytes32 intentId,
        address depositAddress,
        bytes32 saltedMetadataHash,
        uint256 amountWei,
        bytes32 salt
    ) public pure returns (bytes32) {
        return
            keccak256(
                abi.encode(intentId, depositAddress, saltedMetadataHash, amountWei, salt)
            );
    }

    function _pruneSpendSlots(uint64 nowTs, uint256 maxSteps) internal returns (uint256 pruned) {
        uint256 len = _spendSlots.length;
        uint256 head = _spendHead;
        while (head < len && pruned < maxSteps) {
            SpendSlot storage slot = _spendSlots[head];
            if (!slot.active) {
                head += 1;
                pruned += 1;
                continue;
            }
            if (uint256(slot.timestamp) + ROLLING_WINDOW_SEC <= uint256(nowTs)) {
                slot.active = false;
                _activeRollingSum -= slot.amountWei;
                activeSlotCount -= 1;
                head += 1;
                pruned += 1;
            } else {
                break;
            }
        }
        _spendHead = head;
    }

    function _pruneExecSlots(uint64 nowTs, uint256 maxSteps) internal returns (uint256 pruned) {
        uint256 len = _execSlots.length;
        uint256 head = _execHead;
        while (head < len && pruned < maxSteps) {
            SpendSlot storage slot = _execSlots[head];
            if (!slot.active) {
                head += 1;
                pruned += 1;
                continue;
            }
            if (uint256(slot.timestamp) + ROLLING_WINDOW_SEC <= uint256(nowTs)) {
                slot.active = false;
                _activeExecSum -= slot.amountWei;
                head += 1;
                pruned += 1;
            } else {
                break;
            }
        }
        _execHead = head;
    }
}
