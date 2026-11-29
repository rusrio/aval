// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.26;

import {Test, console2} from "forge-std/Test.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";

import {AvalFixture} from "../utils/AvalFixture.sol";
import {AvalHook} from "../../src/AvalHook.sol";
import {AvalLens} from "../../src/AvalLens.sol";

/// @notice Random sequences of LP, operator, trader and settler actions against two vaults in one pool.
contract AvalHandler is Test {
    AvalInvariantTest internal immutable t;
    AvalHook internal immutable hook;
    AvalLens internal immutable lens;

    address[] internal actors;
    uint256[] internal vaultIds;
    address internal operator;

    uint256 public rebalances;
    uint256 public settlements;
    uint256 public slashes;
    uint256 public safeModeVaults;
    uint256 public withdrawals;
    uint256 public deposits;
    /// @dev Set instead of asserting: with fail-on-revert off, a failing assert in a handler call is swallowed.
    bool public rebalanceLostValue;

    constructor(AvalInvariantTest _t, address[] memory _actors, uint256[] memory _vaultIds, address _operator) {
        t = _t;
        hook = _t.hookRef();
        lens = _t.lensRef();
        actors = _actors;
        vaultIds = _vaultIds;
        operator = _operator;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _vault(uint256 seed) internal view returns (uint256) {
        return vaultIds[seed % vaultIds.length];
    }

    function deposit(uint256 actorSeed, uint256 vaultSeed, uint256 usdcAmount, uint256 wethAmount) external {
        (uint256 a0, uint256 a1) = t.amountsOf(bound(usdcAmount, 0, 50_000e6), bound(wethAmount, 0, 15 ether));
        vm.prank(_actor(actorSeed));
        try hook.deposit(_vault(vaultSeed), a0, a1) {
            deposits++;
        } catch {}
    }

    function cancelDeposit(uint256 actorSeed, uint256 vaultSeed) external {
        vm.prank(_actor(actorSeed));
        try hook.cancelDeposit(_vault(vaultSeed)) {} catch {}
    }

    function withdraw(uint256 actorSeed, uint256 vaultSeed, uint256 fractionBps) external {
        address actor = _actor(actorSeed);
        uint256 id = _vault(vaultSeed);
        vm.prank(actor);
        hook.claimShares(id);
        uint256 shares = hook.sharesOf(id, actor) * bound(fractionBps, 1, 10_000) / 10_000;
        if (shares == 0) return;
        vm.prank(actor);
        try hook.withdraw(id, shares, 0, 0) {
            withdrawals++;
        } catch {}
    }

    /// Invariant 3: rebalance never lowers the vault value at TWAP beyond the spot/TWAP divergence the policy allows.
    function rebalance(uint256 vaultSeed, int256 offset, uint256 halfWidthSeed) external {
        uint256 id = _vault(vaultSeed);
        if (!lens.isTwapWarm(t.poolIdRef())) return;
        int24 twap = lens.getTwapTick(t.poolIdRef());
        int24 center = int24((int256(twap) + bound(offset, -540, 540)) / 60 * 60);
        int24 half = int24(int256(bound(halfWidthSeed, 1, 100)) * 60);
        int24 lower = center - half;
        int24 upper = center + half;
        if (lower < TickMath.minUsableTick(60) || upper > TickMath.maxUsableTick(60)) return;

        uint256 before = lens.getVaultValue(id);
        vm.prank(operator);
        try hook.rebalance(id, lower, upper) {
            rebalances++;
            uint256 maxLossBps = lens.getVault(id).policy.maxSpotTwapDeviationBps;
            if (lens.getVaultValue(id) * 10_000 < before * (10_000 - maxLossBps)) rebalanceLostValue = true;
        } catch {}
    }

    function swap(bool zeroForOne, uint256 amountSeed) external {
        // Input token: up to 10k USDC or 3 WETH.
        t.swapExternal(zeroForOne, bound(amountSeed, 1, 1_000) * (t.isToken0Usdc() == zeroForOne ? 10e6 : 0.003 ether));
    }

    function warp(uint256 dt) external {
        vm.warp(vm.getBlockTimestamp() + bound(dt, 30, 900));
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev Jumps to the end of the current epoch and settles every vault (epochs are what slashing acts on).
    function closeEpoch() external {
        uint256 epochEnd;
        for (uint256 i; i < vaultIds.length; ++i) {
            AvalHook.Vault memory v = lens.getVault(vaultIds[i]);
            uint256 end = uint256(v.epochStart) + v.policy.epochLength;
            if (end > epochEnd) epochEnd = end;
        }
        if (epochEnd > vm.getBlockTimestamp()) vm.warp(epochEnd);
        vm.roll(vm.getBlockNumber() + 1);
        for (uint256 i; i < vaultIds.length; ++i) {
            this.settle(i);
        }
    }

    function settle(uint256 vaultSeed) public {
        uint256 id = _vault(vaultSeed);
        AvalHook.Vault memory before = lens.getVault(id);
        try hook.settleEpoch(id) {
            settlements++;
            AvalHook.Vault memory afterV = lens.getVault(id);
            if (afterV.bond < before.bond) slashes++;
            if (afterV.safeMode && !before.safeMode) safeModeVaults++;
        } catch {}
    }
}

/// @notice Invariants from CLAUDE.md, checked after every handler call.
/// forge-config: default.invariant.runs = 48
/// forge-config: default.invariant.depth = 80
/// forge-config: default.invariant.fail-on-revert = false
contract AvalInvariantTest is AvalFixture {
    using StateLibrary for IPoolManager;

    AvalHandler internal handler;
    address[] internal actors;
    uint256[] internal vaultIds;
    uint256 internal weakBond;

    function setUp() public override {
        super.setUp();
        weakBond = hook.MIN_BOND() + 200e6;
        vaultIds.push(createDefaultVault());
        vm.prank(owner);
        vaultIds.push(hook.createVault(key, defaultPolicy(), operator, weakBond, initSqrtPrice));

        actors.push(alice);
        actors.push(bob);
        actors.push(makeAddr("carol"));
        _fund(actors[2]);

        // Seed: an active, deployed vault so swaps have liquidity from the start.
        depositAs(alice, vaultIds[0], 200_000e6, 60 ether);
        // Lazy, all-USDC vault with a thin bond: ETH rallies slash it, repeated slashes push it into safe mode.
        depositAs(bob, vaultIds[1], 9_000e6, 0);
        warpAndRoll(defaultPolicy().epochLength);
        hook.settleEpoch(vaultIds[0]);
        hook.settleEpoch(vaultIds[1]);
        (int24 lower, int24 upper) = rangeAround(spotTick(), 6000);
        vm.prank(operator);
        hook.rebalance(vaultIds[0], lower, upper);

        handler = new AvalHandler(this, actors, vaultIds, operator);
        targetContract(address(handler));
    }

    // ------------------------------------------------------------------
    // Callbacks for the handler
    // ------------------------------------------------------------------

    function hookRef() external view returns (AvalHook) {
        return hook;
    }

    function lensRef() external view returns (AvalLens) {
        return lens;
    }

    function poolIdRef() external view returns (PoolId) {
        return poolId;
    }

    function isToken0Usdc() external view returns (bool) {
        return usdcIs0;
    }

    function amountsOf(uint256 usdcAmount, uint256 wethAmount) external view returns (uint256, uint256) {
        return amounts(usdcAmount, wethAmount);
    }

    function swapExternal(bool zeroForOne, uint256 amountIn) external {
        try this.swapUnsafe(zeroForOne, amountIn) {} catch {}
    }

    function swapUnsafe(bool zeroForOne, uint256 amountIn) external {
        require(msg.sender == address(this));
        swap(zeroForOne, amountIn);
    }

    // ------------------------------------------------------------------
    // Invariants
    // ------------------------------------------------------------------

    /// @dev Coverage of the run (visible with -vv): how often each interesting path actually executed.
    function afterInvariant() external view {
        console2.log("deposits", handler.deposits(), "withdrawals", handler.withdrawals());
        console2.log("rebalances", handler.rebalances(), "settlements", handler.settlements());
        console2.log("slashes", handler.slashes(), "safeModeEntries", handler.safeModeVaults());
    }

    /// 1 + accounting rule: every token a vault tracks (idle, queued, bond) is actually held by the hook.
    function invariant_trackedBalancesAreBacked() public view {
        uint256 usdcTracked;
        uint256 wethTracked;
        for (uint256 i; i < vaultIds.length; ++i) {
            AvalHook.Vault memory v = lens.getVault(vaultIds[i]);
            (uint256 u, uint256 w) =
                usdcIs0 ? (v.idle0 + v.pending0, v.idle1 + v.pending1) : (v.idle1 + v.pending1, v.idle0 + v.pending0);
            usdcTracked += u + v.bond;
            wethTracked += w;
        }
        assertGe(usdc.balanceOf(address(hook)), usdcTracked, "USDC");
        assertGe(weth.balanceOf(address(hook)), wethTracked, "WETH");
    }

    /// 1: claimed shares never exceed the vault's total shares.
    function invariant_claimedSharesWithinTotal() public view {
        for (uint256 i; i < vaultIds.length; ++i) {
            uint256 claimed;
            for (uint256 j; j < actors.length; ++j) {
                claimed += hook.sharesOf(vaultIds[i], actors[j]);
            }
            assertLe(claimed, lens.getVault(vaultIds[i]).totalShares);
        }
    }

    /// 4: the bond only ever decreases through slashing (no top-ups or withdrawals in this run).
    function invariant_slashNeverExceedsBond() public view {
        assertLe(lens.getVault(vaultIds[0]).bond, DEFAULT_BOND);
        assertLe(lens.getVault(vaultIds[1]).bond, weakBond);
    }

    /// 6: each vault's recorded liquidity is its position in the PoolManager, and the pool's active liquidity
    ///    comes only from vault positions.
    function invariant_onlyVaultLiquidity() public view {
        (, int24 tick,,) = poolManager.getSlot0(poolId);
        uint256 activeFromVaults;
        for (uint256 i; i < vaultIds.length; ++i) {
            AvalHook.Vault memory v = lens.getVault(vaultIds[i]);
            (uint128 liq,,) =
                poolManager.getPositionInfo(poolId, address(hook), v.tickLower, v.tickUpper, bytes32(vaultIds[i]));
            assertEq(liq, v.liquidity, "position liquidity");
            if (v.tickLower <= tick && tick < v.tickUpper) activeFromVaults += v.liquidity;
        }
        assertEq(poolManager.getLiquidity(poolId), activeFromVaults, "active liquidity");
    }

    /// 3: no rebalance ever lowered vault value at TWAP beyond the policy's spot/TWAP divergence bound.
    function invariant_rebalanceKeepsValue() public view {
        assertFalse(handler.rebalanceLostValue());
    }

    /// A vault with no shares holds no liquidity (the last withdrawal removes the whole position).
    function invariant_emptyVaultHoldsNoLiquidity() public view {
        for (uint256 i; i < vaultIds.length; ++i) {
            AvalHook.Vault memory v = lens.getVault(vaultIds[i]);
            if (v.totalShares == 0) {
                assertEq(v.liquidity, 0);
            }
        }
    }
}
