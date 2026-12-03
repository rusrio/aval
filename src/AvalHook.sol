// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";
import {CurrencySettler} from "@openzeppelin/uniswap-hooks/src/utils/CurrencySettler.sol";

import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager, SwapParams, ModifyLiquidityParams} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint128} from "@uniswap/v4-core/src/libraries/FixedPoint128.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";

import {ERC20} from "solmate/src/tokens/ERC20.sol";
import {SafeTransferLib} from "solmate/src/utils/SafeTransferLib.sol";
import {ReentrancyGuard} from "solmate/src/utils/ReentrancyGuard.sol";

import {PolicyLib} from "./libraries/PolicyLib.sol";
import {TwapLib} from "./libraries/TwapLib.sol";
import {PerformanceLib} from "./libraries/PerformanceLib.sol";

/// @title AvalHook
/// @notice Uniswap v4 hook for curated liquidity vaults. An operator (AI agent) moves each vault's range under
///         on-chain hard limits; the vault owner posts a bond that is slashed to LPs on underperformance (M2).
/// @dev One hook per chain, one pool per pair, many vaults per pool (position salt = vaultId).
///      Thanks to v4's `noSelfCall`, the hook's own initialize/modifyLiquidity calls skip its callbacks, so
///      `beforeInitialize` / `beforeAddLiquidity` / `beforeRemoveLiquidity` simply revert for everyone else.
contract AvalHook is BaseHook, IUnlockCallback, ReentrancyGuard {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using CurrencySettler for Currency;
    using SafeTransferLib for ERC20;
    using TwapLib for TwapLib.Oracle;

    // ------------------------------------------------------------------
    // Platform constants
    // ------------------------------------------------------------------

    int24 public constant TICK_SPACING = 60;
    /// @notice Dynamic fee parameters, in pips (1e6 = 100%).
    uint24 public constant BASE_FEE = 500;
    uint24 public constant MAX_FEE = 10_000;
    uint24 public constant FEE_SLOPE_PER_TICK = 50;
    uint24 public constant FREE_DEVIATION_TICKS = 10;
    /// @notice Minimum value of a single deposit, in bond-token units (1 mUSDC). Checked at spot: manipulating
    ///         spot can only let dust through, which is harmless. Prevents deposits that would mint 0 shares.
    uint256 public constant MIN_DEPOSIT_VALUE = 1e6;
    /// @notice Minimum bond (mUSDC, 6 decimals) a vault with LPs must keep. Below it the vault enters safe mode (M2).
    uint256 public constant MIN_BOND = 1_000e6;
    /// @notice maxTVL = bond * MAX_LEVERAGE (TVL = active value + queued deposits, at TWAP).
    uint256 public constant MAX_LEVERAGE = 10;

    /// @notice The bond token (mUSDC). One side of every pair must be this token.
    address public immutable bondToken;
    /// @notice TWAP window in seconds used for every limit check and valuation.
    uint32 public immutable twapWindow;
    /// @notice Minimum seconds between oracle checkpoints.
    uint32 public immutable twapGranularity;

    // ------------------------------------------------------------------
    // Types
    // ------------------------------------------------------------------

    enum Action {
        WITHDRAW,
        REBALANCE
    }

    struct PoolInfo {
        bool initialized;
        bool bondIsToken0;
    }

    struct Vault {
        PoolKey key;
        address owner;
        address operator;
        PolicyLib.Policy policy;
        // position
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        // accounting (never derived from balanceOf)
        uint256 idle0;
        uint256 idle1;
        uint256 totalShares;
        uint256 pending0;
        uint256 pending1;
        uint256 bond;
        uint256 bondWithdrawalAmount;
        uint64 bondWithdrawalEpoch;
        // epochs
        uint64 epoch;
        uint64 epochStart;
        uint64 lastRebalance;
        uint16 rebalancesThisEpoch;
        /// @dev Bond below MIN_BOND: operator disabled, deposits blocked, liquidity kept full range.
        bool safeMode;
        // benchmark, reset at every settlement (zero shares = no benchmark this epoch)
        uint256 benchValue0;
        uint256 benchShares0;
        uint160 benchSqrtPrice0;
        // operator change, executable once epoch >= operatorChangeEpoch + 2
        address pendingOperator;
        uint64 operatorChangeEpoch;
        // in-range ratio: position fee growth accrued this epoch, and pool fee growth at epoch start (wrapping)
        uint256 inRange0;
        uint256 inRange1;
        uint256 globalStart0;
        uint256 globalStart1;
        // performance fee shares charged last settlement: vested or burned at the next one
        uint256 lockedFeeShares;
    }

    struct PendingDeposit {
        uint64 epoch;
        uint256 amount0;
        uint256 amount1;
    }

    /// @notice Conversion rate fixed when an epoch's queued deposits are activated.
    /// @dev shares = value(amounts at sqrtPriceX96) * shareNum / valueDen.
    struct EpochRate {
        uint160 sqrtPriceX96;
        uint256 shareNum;
        uint256 valueDen;
    }

    // ------------------------------------------------------------------
    // Storage
    // ------------------------------------------------------------------

    mapping(address token => bool) public isAllowedToken;
    mapping(PoolId => PoolInfo) public pools;
    mapping(PoolId => TwapLib.Oracle) internal _oracles;

    uint256 public nextVaultId = 1;
    mapping(uint256 vaultId => Vault) internal _vaults;
    mapping(uint256 vaultId => mapping(address user => uint256)) public sharesOf;
    mapping(uint256 vaultId => mapping(address user => PendingDeposit)) public pendingDeposits;
    mapping(uint256 vaultId => mapping(uint64 epoch => EpochRate)) public epochRates;

    // ------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------

    event VaultCreated(
        uint256 indexed vaultId, PoolId indexed poolId, address indexed owner, address operator, uint256 bond
    );
    event PolicyUpdated(uint256 indexed vaultId);
    event Deposited(uint256 indexed vaultId, address indexed user, uint64 epoch, uint256 amount0, uint256 amount1);
    event DepositCancelled(uint256 indexed vaultId, address indexed user, uint256 amount0, uint256 amount1);
    event SharesClaimed(uint256 indexed vaultId, address indexed user, uint64 epoch, uint256 shares);
    event Withdrawn(uint256 indexed vaultId, address indexed user, uint256 shares, uint256 amount0, uint256 amount1);
    event Rebalanced(
        uint256 indexed vaultId, int24 tickLower, int24 tickUpper, uint128 liquidity, int24 twapTick, int24 spotTick
    );
    event BondAdded(uint256 indexed vaultId, uint256 amount);
    event BondWithdrawalRequested(uint256 indexed vaultId, uint256 amount, uint64 epoch);
    event BondWithdrawalCancelled(uint256 indexed vaultId);
    event BondWithdrawn(uint256 indexed vaultId, uint256 amount);
    event Slashed(uint256 indexed vaultId, uint64 indexed epoch, uint256 amount);
    event OperatorChangeProposed(uint256 indexed vaultId, address indexed newOperator, uint64 epoch);
    event OperatorChangeCancelled(uint256 indexed vaultId);
    event OperatorChanged(uint256 indexed vaultId, address indexed oldOperator, address indexed newOperator);
    event SafeModeEntered(uint256 indexed vaultId, uint256 bond);
    event SafeModeExited(uint256 indexed vaultId);
    event PerformanceFeeCharged(uint256 indexed vaultId, uint64 indexed epoch, uint256 feeValue, uint256 shares);
    event FeeVested(uint256 indexed vaultId, address indexed owner, uint256 shares);
    event FeeClawedBack(uint256 indexed vaultId, uint256 shares);
    /// @param vaultValue Vault value at TWAP before the slash (bond token).
    /// @param benchmarkValue Benchmark scaled to `totalShares` (0 if the epoch started without shares).
    /// @param inRangeBps Share of the pool's fee growth the vault's position captured this epoch (bps).
    event EpochSettled(
        uint256 indexed vaultId,
        uint64 indexed epoch,
        int24 twapTick,
        uint256 vaultValue,
        uint256 benchmarkValue,
        uint256 totalShares,
        uint256 depositValue,
        uint256 sharesMinted,
        uint256 inRangeBps
    );

    // ------------------------------------------------------------------
    // Errors
    // ------------------------------------------------------------------

    error OnlyAvalPools();
    error OnlyHookLiquidity();
    error InvalidPoolKey();
    error TokenNotAllowed();
    error ZeroAddress();
    error ZeroAmount();
    error DepositTooSmall();
    error DonationsDisabled();
    error BondTooLow();
    error TvlCapExceeded();
    error BondWithdrawalLocked();
    error NoBondWithdrawal();
    error SafeModeActive();
    error VaultNotFound();
    error OnlyOwner();
    error OnlyOperator();
    error NoOperatorChange();
    error OperatorChangeLocked();
    error PolicyLocked();
    error NothingPending();
    error InsufficientShares();
    error Slippage();
    error EpochNotOver();
    error CooldownActive();
    error TooManyRebalances();
    error InvalidRange();
    error InvalidWidth();
    error RangeTooFarFromTwap();
    error SpotTooFarFromTwap();

    // ------------------------------------------------------------------
    // Constructor
    // ------------------------------------------------------------------

    /// @param _poolManager The v4 PoolManager.
    /// @param _bondToken The bond token (mUSDC); must be in `allowedTokens`.
    /// @param allowedTokens Token allowlist (immutable after deployment).
    /// @param _twapWindow TWAP window in seconds (> 0).
    constructor(IPoolManager _poolManager, address _bondToken, address[] memory allowedTokens, uint32 _twapWindow)
        BaseHook(_poolManager)
    {
        if (_bondToken == address(0)) revert ZeroAddress();
        if (_twapWindow == 0) revert ZeroAmount();
        bondToken = _bondToken;
        twapWindow = _twapWindow;
        uint32 granularity = _twapWindow / uint32(TwapLib.CARDINALITY / 2);
        twapGranularity = granularity == 0 ? 1 : granularity;
        for (uint256 i; i < allowedTokens.length; ++i) {
            isAllowedToken[allowedTokens[i]] = true;
        }
        isAllowedToken[_bondToken] = true;
    }

    /// @inheritdoc BaseHook
    function getHookPermissions() public pure override returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: true,
            afterInitialize: false,
            beforeAddLiquidity: true,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: true,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: false,
            beforeDonate: true,
            afterDonate: false,
            beforeSwapReturnDelta: false,
            afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    // ------------------------------------------------------------------
    // Vault lifecycle
    // ------------------------------------------------------------------

    /// @notice Creates a vault on the pool `key`, initializing the pool at `sqrtPriceX96` if it doesn't exist.
    /// @param key Pool key: allowlisted pair with the bond token on one side, dynamic fee, `TICK_SPACING`, this hook.
    /// @param policy Rebalancing policy, within `PolicyLib` bounds.
    /// @param operator Address allowed to call `rebalance()`.
    /// @param bondAmount Bond (in bond token) pulled from the caller.
    /// @param sqrtPriceX96 Initial price, only used if the pool is not initialized yet.
    /// @return vaultId The new vault id.
    function createVault(
        PoolKey calldata key,
        PolicyLib.Policy calldata policy,
        address operator,
        uint256 bondAmount,
        uint160 sqrtPriceX96
    ) external nonReentrant returns (uint256 vaultId) {
        _validatePoolKey(key);
        PolicyLib.validate(policy, key.tickSpacing);
        if (operator == address(0)) revert ZeroAddress();
        if (bondAmount < MIN_BOND) revert BondTooLow();

        PoolId id = key.toId();
        if (!pools[id].initialized) _initPool(key, id, sqrtPriceX96);

        vaultId = nextVaultId++;
        Vault storage v = _vaults[vaultId];
        v.key = key;
        v.owner = msg.sender;
        v.operator = operator;
        v.policy = policy;
        v.bond = bondAmount;
        v.epochStart = uint64(block.timestamp);
        (v.globalStart0, v.globalStart1) = poolManager.getFeeGrowthGlobals(id);

        if (bondAmount > 0) ERC20(bondToken).safeTransferFrom(msg.sender, address(this), bondAmount);
        emit VaultCreated(vaultId, id, msg.sender, operator, bondAmount);
    }

    /// @notice Replaces the vault policy. Only possible while the vault has no deposits (active or queued).
    /// @param vaultId The vault.
    /// @param policy The new policy.
    function setPolicy(uint256 vaultId, PolicyLib.Policy calldata policy) external {
        Vault storage v = _ownedVault(vaultId);
        if (v.totalShares != 0 || v.pending0 != 0 || v.pending1 != 0) revert PolicyLocked();
        PolicyLib.validate(policy, v.key.tickSpacing);
        v.policy = policy;
        emit PolicyUpdated(vaultId);
    }

    // ------------------------------------------------------------------
    // LP flows
    // ------------------------------------------------------------------

    /// @notice Queues a deposit; it becomes active (shares minted at TWAP) at the next `settleEpoch`.
    /// @param vaultId The vault.
    /// @param amount0 Amount of currency0.
    /// @param amount1 Amount of currency1.
    function deposit(uint256 vaultId, uint256 amount0, uint256 amount1) external nonReentrant {
        Vault storage v = _vault(vaultId);
        if (v.safeMode) revert SafeModeActive();
        if (amount0 == 0 && amount1 == 0) revert ZeroAmount();
        PoolId id = v.key.toId();
        (uint160 spotSqrtPrice,,,) = poolManager.getSlot0(id);
        if (
            PerformanceLib.valueInBond(amount0, amount1, spotSqrtPrice, pools[id].bondIsToken0, false)
                < MIN_DEPOSIT_VALUE
        ) revert DepositTooSmall();
        _claim(vaultId, v, msg.sender);

        PendingDeposit storage pd = pendingDeposits[vaultId][msg.sender];
        pd.epoch = v.epoch;
        pd.amount0 += amount0;
        pd.amount1 += amount1;
        v.pending0 += amount0;
        v.pending1 += amount1;
        if (_tvl(vaultId, v, id) > v.bond * MAX_LEVERAGE) revert TvlCapExceeded();

        _pull(v.key.currency0, amount0);
        _pull(v.key.currency1, amount1);
        emit Deposited(vaultId, msg.sender, v.epoch, amount0, amount1);
    }

    /// @notice Cancels the caller's queued (not yet activated) deposit and returns the tokens.
    /// @param vaultId The vault.
    function cancelDeposit(uint256 vaultId) external nonReentrant {
        Vault storage v = _vault(vaultId);
        PendingDeposit memory pd = pendingDeposits[vaultId][msg.sender];
        if (pd.epoch != v.epoch || (pd.amount0 == 0 && pd.amount1 == 0)) revert NothingPending();

        delete pendingDeposits[vaultId][msg.sender];
        v.pending0 -= pd.amount0;
        v.pending1 -= pd.amount1;

        _push(v.key.currency0, msg.sender, pd.amount0);
        _push(v.key.currency1, msg.sender, pd.amount1);
        emit DepositCancelled(vaultId, msg.sender, pd.amount0, pd.amount1);
    }

    /// @notice Converts the caller's activated deposits into shares. Also done implicitly on deposit/withdraw.
    /// @param vaultId The vault.
    function claimShares(uint256 vaultId) external nonReentrant {
        _claim(vaultId, _vault(vaultId), msg.sender);
    }

    /// @notice Burns `shares` and returns the pro-rata part of the position and idle balances, in kind.
    /// @param vaultId The vault.
    /// @param shares Shares to burn.
    /// @param min0 Minimum currency0 out.
    /// @param min1 Minimum currency1 out.
    function withdraw(uint256 vaultId, uint256 shares, uint256 min0, uint256 min1)
        external
        nonReentrant
        returns (uint256 amount0, uint256 amount1)
    {
        Vault storage v = _vault(vaultId);
        _claim(vaultId, v, msg.sender);
        if (shares == 0) revert ZeroAmount();
        if (sharesOf[vaultId][msg.sender] < shares) revert InsufficientShares();

        uint256 total = v.totalShares;
        sharesOf[vaultId][msg.sender] -= shares;

        if (v.liquidity > 0) {
            uint128 liq = uint128(PerformanceLib.proRata(v.liquidity, shares, total));
            bytes memory res = poolManager.unlock(abi.encode(Action.WITHDRAW, vaultId, int24(0), int24(0), liq));
            (uint256 p0, uint256 p1, uint256 f0, uint256 f1) = abi.decode(res, (uint256, uint256, uint256, uint256));
            v.liquidity -= liq;
            v.idle0 += f0;
            v.idle1 += f1;
            amount0 = p0;
            amount1 = p1;
        }

        uint256 idleOut0 = PerformanceLib.proRata(v.idle0, shares, total);
        uint256 idleOut1 = PerformanceLib.proRata(v.idle1, shares, total);
        v.idle0 -= idleOut0;
        v.idle1 -= idleOut1;
        v.totalShares = total - shares;
        amount0 += idleOut0;
        amount1 += idleOut1;
        if (amount0 < min0 || amount1 < min1) revert Slippage();

        _push(v.key.currency0, msg.sender, amount0);
        _push(v.key.currency1, msg.sender, amount1);
        emit Withdrawn(vaultId, msg.sender, shares, amount0, amount1);
    }

    // ------------------------------------------------------------------
    // Bond
    // ------------------------------------------------------------------

    /// @notice Adds `amount` of bond token to the vault's bond. Only the owner. Exits safe mode once the bond is
    ///         back at `MIN_BOND` (the position stays full range until the operator rebalances).
    /// @param vaultId The vault.
    /// @param amount Bond to add.
    function addBond(uint256 vaultId, uint256 amount) external nonReentrant {
        Vault storage v = _ownedVault(vaultId);
        if (amount == 0) revert ZeroAmount();
        v.bond += amount;
        if (v.safeMode && v.bond >= MIN_BOND) {
            v.safeMode = false;
            emit SafeModeExited(vaultId);
        }
        ERC20(bondToken).safeTransferFrom(msg.sender, address(this), amount);
        emit BondAdded(vaultId, amount);
    }

    /// @notice Requests a bond withdrawal. It stays slashable and becomes executable after one full epoch
    ///         (i.e. once the request's epoch and the next one have both been settled). Replaces any prior request.
    /// @param vaultId The vault.
    /// @param amount Bond to withdraw.
    function requestBondWithdrawal(uint256 vaultId, uint256 amount) external {
        Vault storage v = _ownedVault(vaultId);
        if (amount == 0) revert ZeroAmount();
        v.bondWithdrawalAmount = amount;
        v.bondWithdrawalEpoch = v.epoch;
        emit BondWithdrawalRequested(vaultId, amount, v.epoch);
    }

    /// @notice Cancels the pending bond withdrawal request.
    /// @param vaultId The vault.
    function cancelBondWithdrawal(uint256 vaultId) external {
        Vault storage v = _ownedVault(vaultId);
        if (v.bondWithdrawalAmount == 0) revert NoBondWithdrawal();
        v.bondWithdrawalAmount = 0;
        emit BondWithdrawalCancelled(vaultId);
    }

    /// @notice Executes the matured bond withdrawal (capped at the current, possibly slashed, bond).
    /// @dev While the vault holds value, the remaining bond must stay >= MIN_BOND and cover TVL / MAX_LEVERAGE.
    /// @param vaultId The vault.
    function executeBondWithdrawal(uint256 vaultId) external nonReentrant {
        Vault storage v = _ownedVault(vaultId);
        uint256 requested = v.bondWithdrawalAmount;
        if (requested == 0) revert NoBondWithdrawal();
        if (v.epoch < uint256(v.bondWithdrawalEpoch) + 2) revert BondWithdrawalLocked();

        uint256 amount = requested < v.bond ? requested : v.bond;
        uint256 newBond = v.bond - amount;
        uint256 tvl = _tvl(vaultId, v, v.key.toId());
        if (tvl >= MIN_DEPOSIT_VALUE) {
            if (newBond < MIN_BOND) revert BondTooLow();
            if (tvl > newBond * MAX_LEVERAGE) revert TvlCapExceeded();
        }

        v.bondWithdrawalAmount = 0;
        v.bond = newBond;
        ERC20(bondToken).safeTransfer(msg.sender, amount);
        emit BondWithdrawn(vaultId, amount);
    }

    // ------------------------------------------------------------------
    // Operator
    // ------------------------------------------------------------------

    /// @notice Proposes a new operator. Executable after one full epoch (once the proposal's epoch and the next one
    ///         have both been settled), so LPs can withdraw first. Replaces any prior proposal. Only the owner.
    /// @param vaultId The vault.
    /// @param newOperator The proposed operator.
    function proposeOperator(uint256 vaultId, address newOperator) external {
        Vault storage v = _ownedVault(vaultId);
        if (newOperator == address(0)) revert ZeroAddress();
        v.pendingOperator = newOperator;
        v.operatorChangeEpoch = v.epoch;
        emit OperatorChangeProposed(vaultId, newOperator, v.epoch);
    }

    /// @notice Cancels the pending operator change. Only the owner.
    /// @param vaultId The vault.
    function cancelOperatorChange(uint256 vaultId) external {
        Vault storage v = _ownedVault(vaultId);
        if (v.pendingOperator == address(0)) revert NoOperatorChange();
        v.pendingOperator = address(0);
        emit OperatorChangeCancelled(vaultId);
    }

    /// @notice Executes the matured operator change. Only the owner.
    /// @param vaultId The vault.
    function executeOperatorChange(uint256 vaultId) external {
        Vault storage v = _ownedVault(vaultId);
        address next = v.pendingOperator;
        if (next == address(0)) revert NoOperatorChange();
        if (v.epoch < uint256(v.operatorChangeEpoch) + 2) revert OperatorChangeLocked();
        emit OperatorChanged(vaultId, v.operator, next);
        v.operator = next;
        v.pendingOperator = address(0);
    }

    /// @notice Moves the vault's liquidity to [tickLower, tickUpper). Only the operator, within policy limits.
    /// @dev Removes all liquidity (fees go to idle), adds the max liquidity idle balances allow at spot,
    ///      leaves the rest idle. No swaps, so the vault's value at TWAP is unchanged.
    /// @param vaultId The vault.
    /// @param tickLower New lower tick (multiple of tick spacing).
    /// @param tickUpper New upper tick (multiple of tick spacing).
    function rebalance(uint256 vaultId, int24 tickLower, int24 tickUpper) external nonReentrant {
        Vault storage v = _vault(vaultId);
        if (msg.sender != v.operator) revert OnlyOperator();
        if (v.safeMode) revert SafeModeActive();

        PoolId id = v.key.toId();
        (, int24 spotTick,,) = poolManager.getSlot0(id);
        int24 twapTick = _oracles[id].consult(spotTick, twapWindow);
        _checkRebalanceLimits(v, tickLower, tickUpper, spotTick, twapTick);

        v.lastRebalance = uint64(block.timestamp);
        v.rebalancesThisEpoch++;
        poolManager.unlock(abi.encode(Action.REBALANCE, vaultId, tickLower, tickUpper, uint128(0)));
        emit Rebalanced(vaultId, tickLower, tickUpper, v.liquidity, twapTick, spotTick);
    }

    // ------------------------------------------------------------------
    // Epochs
    // ------------------------------------------------------------------

    /// @notice Closes the current epoch. Callable by anyone.
    /// @dev Order: valuation at TWAP -> slash vs benchmark -> (perf fee, M2) -> activate queued deposits ->
    ///      start the new epoch's benchmark -> safe mode (enter if bond < MIN_BOND; while active, redeploy full range). Slashed bond moves into the vault's idle bond-token balance before
    ///      deposits are activated, so it accrues only to LPs that bore the underperformance.
    /// @param vaultId The vault.
    function settleEpoch(uint256 vaultId) external nonReentrant {
        Vault storage v = _vault(vaultId);
        if (block.timestamp < uint256(v.epochStart) + v.policy.epochLength) revert EpochNotOver();

        PoolId id = v.key.toId();
        int24 twapTick = _twapTick(id);
        uint160 sqrtTwap = TickMath.getSqrtPriceAtTick(twapTick);
        bool bond0 = pools[id].bondIsToken0;
        uint64 epoch = v.epoch;
        uint256 totalShares = v.totalShares;

        uint256 vaultValue = _vaultValue(vaultId, v, id, sqrtTwap, bond0);
        uint256 benchmark = _benchmark(v, sqrtTwap, bond0);
        uint256 slashed =
            PerformanceLib.slashAmount(benchmark, vaultValue, v.policy.toleranceBps, v.policy.slashRatioBps, v.bond);
        if (slashed > 0) _slash(vaultId, v, epoch, bond0, slashed);
        bool underperformed = PerformanceLib.shortfall(benchmark, vaultValue, v.policy.toleranceBps) > 0;
        uint256 shares = _performanceFee(vaultId, v, epoch, underperformed, benchmark, vaultValue, totalShares);

        uint256 depositValue = PerformanceLib.valueInBond(v.pending0, v.pending1, sqrtTwap, bond0, false);
        uint256 postSlashValue = vaultValue + slashed;
        uint256 minted = PerformanceLib.sharesForDeposit(depositValue, shares, postSlashValue);

        epochRates[vaultId][epoch] = EpochRate({
            sqrtPriceX96: sqrtTwap,
            shareNum: shares + PerformanceLib.VIRTUAL_SHARES,
            valueDen: postSlashValue + PerformanceLib.VIRTUAL_ASSETS
        });

        v.totalShares = shares + minted;
        v.idle0 += v.pending0;
        v.idle1 += v.pending1;
        v.pending0 = 0;
        v.pending1 = 0;
        v.epoch = epoch + 1;
        v.epochStart = uint64(block.timestamp);
        v.rebalancesThisEpoch = 0;
        v.benchValue0 = postSlashValue + depositValue;
        v.benchShares0 = shares + minted;
        v.benchSqrtPrice0 = sqrtTwap;
        uint256 inRange = _closeInRange(vaultId, v, id, sqrtTwap, bond0);

        emit EpochSettled(vaultId, epoch, twapTick, vaultValue, benchmark, totalShares, depositValue, minted, inRange);
        _safeModeStep(vaultId, v, id, twapTick);
    }

    // ------------------------------------------------------------------
    // PoolManager callbacks
    // ------------------------------------------------------------------

    /// @notice PoolManager unlock callback; only reachable through this contract's own `unlock` calls.
    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        (Action action, uint256 vaultId, int24 tickLower, int24 tickUpper, uint128 liq) =
            abi.decode(data, (Action, uint256, int24, int24, uint128));
        if (action == Action.WITHDRAW) return _unlockWithdraw(vaultId, liq);
        _unlockRebalance(vaultId, tickLower, tickUpper);
        return "";
    }

    function _beforeInitialize(address, PoolKey calldata, uint160) internal pure override returns (bytes4) {
        revert OnlyAvalPools();
    }

    function _beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        internal
        pure
        override
        returns (bytes4)
    {
        revert OnlyHookLiquidity();
    }

    function _beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        internal
        pure
        override
        returns (bytes4)
    {
        revert OnlyHookLiquidity();
    }

    /// @dev Donations would land on vault positions as fake fees and distort in-range ratio and benchmark.
    function _beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        internal
        pure
        override
        returns (bytes4)
    {
        revert DonationsDisabled();
    }

    /// @dev O(1) in the number of vaults: one oracle update + one bounded TWAP read.
    function _beforeSwap(address, PoolKey calldata key, SwapParams calldata, bytes calldata)
        internal
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolId id = key.toId();
        (, int24 tick,,) = poolManager.getSlot0(id);
        TwapLib.Oracle storage oracle = _oracles[id];
        oracle.update(tick, twapGranularity);
        uint24 fee = _dynamicFee(oracle, tick);
        return (this.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fee | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice Raw storage read of `nSlots` consecutive slots from `startSlot`. All views (vault state, TWAP,
    ///         valuation, benchmark) live in AvalLens, which decodes this contract's storage layout.
    /// @param startSlot First slot.
    /// @param nSlots Number of slots.
    function extsload(bytes32 startSlot, uint256 nSlots) external view returns (bytes32[] memory values) {
        values = new bytes32[](nSlots);
        assembly ("memory-safe") {
            let ptr := add(values, 0x20)
            for { let i := 0 } lt(i, nSlots) { i := add(i, 1) } {
                mstore(add(ptr, shl(5, i)), sload(add(startSlot, i)))
            }
        }
    }

    // ------------------------------------------------------------------
    // Internal: liquidity operations (inside unlock)
    // ------------------------------------------------------------------

    function _unlockWithdraw(uint256 vaultId, uint128 liq) internal returns (bytes memory) {
        Vault storage v = _vaults[vaultId];
        _accrueInRange(vaultId, v);
        (BalanceDelta delta, BalanceDelta fees) = _modify(vaultId, v, v.tickLower, v.tickUpper, -int256(uint256(liq)));
        _settleDeltas(v.key, delta.amount0(), delta.amount1());
        // callerDelta = principal + fees, both non-negative when removing.
        uint256 f0 = _toUint(fees.amount0());
        uint256 f1 = _toUint(fees.amount1());
        uint256 p0 = _toUint(delta.amount0()) - f0;
        uint256 p1 = _toUint(delta.amount1()) - f1;
        return abi.encode(p0, p1, f0, f1);
    }

    function _unlockRebalance(uint256 vaultId, int24 tickLower, int24 tickUpper) internal {
        Vault storage v = _vaults[vaultId];
        int256 net0;
        int256 net1;

        if (v.liquidity > 0) {
            _accrueInRange(vaultId, v);
            (BalanceDelta out,) = _modify(vaultId, v, v.tickLower, v.tickUpper, -int256(uint256(v.liquidity)));
            net0 = out.amount0();
            net1 = out.amount1();
            v.idle0 += _toUint(out.amount0());
            v.idle1 += _toUint(out.amount1());
        }

        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(v.key.toId());
        // 1-wei buffer so PoolManager's round-up never exceeds idle balances.
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPriceX96,
            TickMath.getSqrtPriceAtTick(tickLower),
            TickMath.getSqrtPriceAtTick(tickUpper),
            v.idle0 > 0 ? v.idle0 - 1 : 0,
            v.idle1 > 0 ? v.idle1 - 1 : 0
        );

        if (liquidity > 0) {
            (BalanceDelta add,) = _modify(vaultId, v, tickLower, tickUpper, int256(uint256(liquidity)));
            net0 += add.amount0();
            net1 += add.amount1();
            v.idle0 -= _toUint(-add.amount0());
            v.idle1 -= _toUint(-add.amount1());
        }

        v.tickLower = tickLower;
        v.tickUpper = tickUpper;
        v.liquidity = liquidity;
        _settleDeltas(v.key, net0, net1);
    }

    function _modify(uint256 vaultId, Vault storage v, int24 tickLower, int24 tickUpper, int256 liquidityDelta)
        internal
        returns (BalanceDelta delta, BalanceDelta fees)
    {
        (delta, fees) = poolManager.modifyLiquidity(
            v.key,
            ModifyLiquidityParams({
                tickLower: tickLower, tickUpper: tickUpper, liquidityDelta: liquidityDelta, salt: bytes32(vaultId)
            }),
            ""
        );
    }

    /// @dev Positive delta: PoolManager owes the hook -> take. Negative: hook owes -> settle from own balance.
    function _settleDeltas(PoolKey memory key, int256 delta0, int256 delta1) internal {
        if (delta0 > 0) key.currency0.take(poolManager, address(this), uint256(delta0), false);
        else if (delta0 < 0) key.currency0.settle(poolManager, address(this), uint256(-delta0), false);
        if (delta1 > 0) key.currency1.take(poolManager, address(this), uint256(delta1), false);
        else if (delta1 < 0) key.currency1.settle(poolManager, address(this), uint256(-delta1), false);
    }

    // ------------------------------------------------------------------
    // Internal: helpers
    // ------------------------------------------------------------------

    function _vault(uint256 vaultId) internal view returns (Vault storage v) {
        v = _vaults[vaultId];
        if (v.owner == address(0)) revert VaultNotFound();
    }

    function _ownedVault(uint256 vaultId) internal view returns (Vault storage v) {
        v = _vault(vaultId);
        if (msg.sender != v.owner) revert OnlyOwner();
    }

    function _validatePoolKey(PoolKey calldata key) internal view {
        if (address(key.hooks) != address(this)) revert InvalidPoolKey();
        if (key.fee != LPFeeLibrary.DYNAMIC_FEE_FLAG || key.tickSpacing != TICK_SPACING) revert InvalidPoolKey();
        address t0 = Currency.unwrap(key.currency0);
        address t1 = Currency.unwrap(key.currency1);
        if (t0 >= t1) revert InvalidPoolKey();
        if (!isAllowedToken[t0] || !isAllowedToken[t1]) revert TokenNotAllowed();
        if ((t0 == bondToken) == (t1 == bondToken)) revert TokenNotAllowed();
    }

    function _initPool(PoolKey calldata key, PoolId id, uint160 sqrtPriceX96) internal {
        // noSelfCall: our own beforeInitialize is skipped.
        poolManager.initialize(key, sqrtPriceX96);
        pools[id] = PoolInfo({initialized: true, bondIsToken0: Currency.unwrap(key.currency0) == bondToken});
        _oracles[id].initialize();
    }

    /// @dev Converts the user's activated pending deposit into shares at that epoch's rate.
    function _claim(uint256 vaultId, Vault storage v, address user) internal {
        PendingDeposit memory pd = pendingDeposits[vaultId][user];
        if (pd.epoch >= v.epoch || (pd.amount0 == 0 && pd.amount1 == 0)) return;

        EpochRate memory rate = epochRates[vaultId][pd.epoch];
        bool bond0 = pools[v.key.toId()].bondIsToken0;
        uint256 value = PerformanceLib.valueInBond(pd.amount0, pd.amount1, rate.sqrtPriceX96, bond0, false);
        uint256 shares = FullMath.mulDiv(value, rate.shareNum, rate.valueDen);

        delete pendingDeposits[vaultId][user];
        sharesOf[vaultId][user] += shares;
        emit SharesClaimed(vaultId, user, pd.epoch, shares);
    }

    function _checkRebalanceLimits(Vault storage v, int24 tickLower, int24 tickUpper, int24 spotTick, int24 twap)
        internal
        view
    {
        PolicyLib.Policy memory p = v.policy;
        if (v.lastRebalance != 0 && block.timestamp < uint256(v.lastRebalance) + p.cooldown) revert CooldownActive();
        if (v.rebalancesThisEpoch >= p.maxRebalancesPerEpoch) revert TooManyRebalances();

        int24 spacing = v.key.tickSpacing;
        if (
            tickLower >= tickUpper || tickLower % spacing != 0 || tickUpper % spacing != 0
                || tickLower < TickMath.minUsableTick(spacing) || tickUpper > TickMath.maxUsableTick(spacing)
        ) revert InvalidRange();

        uint256 width = uint256(int256(tickUpper) - int256(tickLower));
        if (width < p.minWidthTicks || width > p.maxWidthTicks) revert InvalidWidth();

        int256 center = (int256(tickLower) + int256(tickUpper)) / 2;
        if (_absDiff(center, twap) > p.maxRangeDeviationTicks) revert RangeTooFarFromTwap();
        if (_absDiff(spotTick, twap) > p.maxSpotTwapDeviationBps) revert SpotTooFarFromTwap();
    }

    /// @dev TWAP tick over `twapWindow`, extrapolated with the current tick. Reverts if the oracle is not warm.
    function _twapTick(PoolId id) internal view returns (int24) {
        (, int24 spotTick,,) = poolManager.getSlot0(id);
        return _oracles[id].consult(spotTick, twapWindow);
    }

    /// @dev Benchmark for the current total shares; 0 when the epoch started without shares or the vault is empty.
    function _benchmark(Vault storage v, uint160 sqrtTwap, bool bond0) internal view returns (uint256) {
        if (v.benchShares0 == 0 || v.totalShares == 0) return 0;
        return
            PerformanceLib.benchmarkValue(
                v.benchValue0, v.benchShares0, v.totalShares, v.benchSqrtPrice0, sqrtTwap, bond0
            );
    }

    /// @dev Enters safe mode if the bond is below MIN_BOND. While in safe mode, moves everything to a full-range
    ///      position; skipped (retried next settlement) if spot is beyond the policy's spot/TWAP limit, so spot
    ///      manipulation can neither force a bad deployment nor block settlement.
    function _safeModeStep(uint256 vaultId, Vault storage v, PoolId id, int24 twapTick) internal {
        if (!v.safeMode) {
            if (v.bond >= MIN_BOND) return;
            v.safeMode = true;
            emit SafeModeEntered(vaultId, v.bond);
        }
        (, int24 spotTick,,) = poolManager.getSlot0(id);
        if (_absDiff(spotTick, twapTick) > v.policy.maxSpotTwapDeviationBps) return;
        int24 lower = TickMath.minUsableTick(v.key.tickSpacing);
        int24 upper = TickMath.maxUsableTick(v.key.tickSpacing);
        poolManager.unlock(abi.encode(Action.REBALANCE, vaultId, lower, upper, uint128(0)));
        emit Rebalanced(vaultId, lower, upper, v.liquidity, twapTick, spotTick);
    }

    /// @dev Moves `amount` of bond into the vault's idle bond-token balance (tokens already sit in the hook).
    /// @dev Settles last epoch's locked fee shares (burned if this epoch underperformed beyond tolerance, otherwise
    ///      vested to the owner), then locks this epoch's fee on value above the benchmark (none in safe mode).
    ///      Runs before queued deposits are activated, so new LPs never pay it. Returns the new share supply.
    function _performanceFee(
        uint256 vaultId,
        Vault storage v,
        uint64 epoch,
        bool underperformed,
        uint256 benchmark,
        uint256 value,
        uint256 shares
    ) internal returns (uint256) {
        uint256 locked = v.lockedFeeShares;
        if (locked > 0) {
            v.lockedFeeShares = 0;
            // With no other holder left, burning would orphan the value: vest instead.
            if (underperformed && shares > locked) {
                shares -= locked;
                emit FeeClawedBack(vaultId, locked);
            } else {
                sharesOf[vaultId][v.owner] += locked;
                emit FeeVested(vaultId, v.owner, locked);
            }
        }
        if (v.safeMode || benchmark == 0 || value <= benchmark) return shares;
        uint256 excess = value - benchmark;
        uint256 fee = PerformanceLib.feeShares(excess, v.policy.performanceFeeBps, value, shares);
        if (fee == 0) return shares;
        v.lockedFeeShares = fee;
        emit PerformanceFeeCharged(vaultId, epoch, (excess * v.policy.performanceFeeBps) / PerformanceLib.BPS, fee);
        return shares + fee;
    }

    function _slash(uint256 vaultId, Vault storage v, uint64 epoch, bool bond0, uint256 amount) internal {
        v.bond -= amount;
        if (bond0) v.idle0 += amount;
        else v.idle1 += amount;
        emit Slashed(vaultId, epoch, amount);
    }

    /// @dev Active value + queued deposits, at TWAP (spot before the oracle is warm), rounded up.
    function _tvl(uint256 vaultId, Vault storage v, PoolId id) internal view returns (uint256) {
        (uint160 spot, int24 tick,,) = poolManager.getSlot0(id);
        (bool ok, int24 twap) = _oracles[id].tryConsult(tick, twapWindow);
        uint160 price = ok ? TickMath.getSqrtPriceAtTick(twap) : spot;
        bool bond0 = pools[id].bondIsToken0;
        return _vaultValue(vaultId, v, id, price, bond0)
            + PerformanceLib.valueInBond(v.pending0, v.pending1, price, bond0, true);
    }

    function _vaultValue(uint256 vaultId, Vault storage v, PoolId id, uint160 sqrtTwap, bool bond0)
        internal
        view
        returns (uint256)
    {
        (uint256 a0, uint256 a1) = PerformanceLib.amountsForLiquidity(
            sqrtTwap, TickMath.getSqrtPriceAtTick(v.tickLower), TickMath.getSqrtPriceAtTick(v.tickUpper), v.liquidity
        );
        (uint256 f0, uint256 f1) = _uncollectedFees(vaultId, v, id);
        return PerformanceLib.valueInBond(a0 + f0 + v.idle0, a1 + f1 + v.idle1, sqrtTwap, bond0, true);
    }

    function _uncollectedFees(uint256 vaultId, Vault storage v, PoolId id)
        internal
        view
        returns (uint256 f0, uint256 f1)
    {
        (uint256 g0, uint256 g1, uint128 liq) = _pendingGrowth(vaultId, v, id);
        f0 = FullMath.mulDiv(g0, liq, FixedPoint128.Q128);
        f1 = FullMath.mulDiv(g1, liq, FixedPoint128.Q128);
    }

    /// @dev Fee growth per liquidity (Q128, wrapping) the position earned since its last modification.
    function _pendingGrowth(uint256 vaultId, Vault storage v, PoolId id)
        internal
        view
        returns (uint256 g0, uint256 g1, uint128 liq)
    {
        if (v.liquidity == 0) return (0, 0, 0);
        uint256 last0;
        uint256 last1;
        (liq, last0, last1) = poolManager.getPositionInfo(id, address(this), v.tickLower, v.tickUpper, bytes32(vaultId));
        (uint256 inside0, uint256 inside1) = poolManager.getFeeGrowthInside(id, v.tickLower, v.tickUpper);
        unchecked {
            g0 = inside0 - last0;
            g1 = inside1 - last1;
        }
    }

    /// @dev Adds the position's pending fee growth to this epoch's in-range accumulator. Must run right before
    ///      every modifyLiquidity on the position (which resets its feeGrowthInsideLast).
    function _accrueInRange(uint256 vaultId, Vault storage v) internal {
        (uint256 g0, uint256 g1,) = _pendingGrowth(vaultId, v, v.key.toId());
        unchecked {
            v.inRange0 += g0;
            v.inRange1 += g1;
        }
    }

    /// @dev Epoch in-range ratio, then restarts the accumulators. The pending growth stays in the position until
    ///      its next modification, so it is pre-subtracted from the new epoch's accumulator (wrapping).
    function _closeInRange(uint256 vaultId, Vault storage v, PoolId id, uint160 sqrtTwap, bool bond0)
        internal
        returns (uint256 bps)
    {
        (uint256 p0, uint256 p1,) = _pendingGrowth(vaultId, v, id);
        (uint256 g0, uint256 g1) = poolManager.getFeeGrowthGlobals(id);
        unchecked {
            bps = PerformanceLib.inRangeBps(
                v.inRange0 + p0, v.inRange1 + p1, g0 - v.globalStart0, g1 - v.globalStart1, sqrtTwap, bond0
            );
            v.inRange0 = 0 - p0;
            v.inRange1 = 0 - p1;
        }
        v.globalStart0 = g0;
        v.globalStart1 = g1;
    }

    function _dynamicFee(TwapLib.Oracle storage oracle, int24 tick) internal view returns (uint24) {
        (bool ok, int24 twap) = oracle.tryConsult(tick, twapWindow);
        if (!ok) return BASE_FEE;
        uint256 dev = _absDiff(tick, twap);
        if (dev <= FREE_DEVIATION_TICKS) return BASE_FEE;
        uint256 fee = BASE_FEE + (dev - FREE_DEVIATION_TICKS) * FEE_SLOPE_PER_TICK;
        return fee > MAX_FEE ? MAX_FEE : uint24(fee);
    }

    function _pull(Currency currency, uint256 amount) internal {
        if (amount > 0) ERC20(Currency.unwrap(currency)).safeTransferFrom(msg.sender, address(this), amount);
    }

    function _push(Currency currency, address to, uint256 amount) internal {
        if (amount > 0) ERC20(Currency.unwrap(currency)).safeTransfer(to, amount);
    }

    function _absDiff(int256 a, int256 b) internal pure returns (uint256) {
        return a >= b ? uint256(a - b) : uint256(b - a);
    }

    function _toUint(int128 x) internal pure returns (uint256) {
        return x > 0 ? uint256(uint128(x)) : 0;
    }
}
