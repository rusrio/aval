// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {AvalFixture} from "../utils/AvalFixture.sol";

/// @notice In-range ratio: share of the pool's fee growth (value-weighted at TWAP) that a vault's position
///         captured over the epoch. Accumulated from the position's own fee growth at every liquidity change.
contract InRangeTest is AvalFixture {
    bytes32 constant EPOCH_SETTLED =
        keccak256("EpochSettled(uint256,uint64,int24,uint256,uint256,uint256,uint256,uint256,uint256)");

    uint256 internal active;
    uint256 internal away;

    function setUp() public override {
        super.setUp();
        active = createDefaultVault();
        away = createDefaultVault();
        depositAs(alice, active, 300_000e6, 100 ether);
        depositAs(bob, away, 30_000e6, 10 ether);
        warpAndRoll(defaultPolicy().epochLength);
        hook.settleEpoch(active);
        hook.settleEpoch(away);
        (int24 lower, int24 upper) = rangeAround(spotTick(), 3000);
        vm.prank(operator);
        hook.rebalance(active, lower, upper);
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    /// @dev Small round trips that keep the price near where it started.
    function _churn(uint256 rounds) internal {
        for (uint256 i; i < rounds; ++i) {
            swap(true, usdcIs0 ? 1_000e6 : 0.3 ether);
            swap(false, usdcIs0 ? 0.3 ether : 1_000e6);
            warpAndRoll(30);
        }
    }

    /// @dev Range wholly above or below spot, as far as the policy allows.
    function _rangeOutside(bool above) internal view returns (int24 lower, int24 upper) {
        int24 c = (spotTick() / 60) * 60;
        return above ? (c + 360, c + 600) : (c - 600, c - 360);
    }

    function _settleRatio(uint256 id) internal returns (uint256 bps) {
        warpAndRoll(defaultPolicy().epochLength);
        vm.recordLogs();
        hook.settleEpoch(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == EPOCH_SETTLED && uint256(logs[i].topics[1]) == id) {
                (,,,,,, bps) = abi.decode(logs[i].data, (int24, uint256, uint256, uint256, uint256, uint256, uint256));
                return bps;
            }
        }
        revert("no EpochSettled");
    }

    // ------------------------------------------------------------------
    // Tests
    // ------------------------------------------------------------------

    function test_inRange_fullWhenAlwaysActive() public {
        _churn(4);
        assertApproxEqAbs(_settleRatio(active), 10_000, 1);
    }

    function test_inRange_zeroWhenOutOfRange() public {
        (int24 lower, int24 upper) = _rangeOutside(true);
        vm.prank(operator);
        hook.rebalance(away, lower, upper);
        _churn(4);
        assertEq(_settleRatio(away), 0);
    }

    function test_inRange_zeroWhenNeverDeployed() public {
        _churn(2);
        assertEq(_settleRatio(away), 0);
    }

    function test_inRange_zeroWithoutSwaps() public {
        assertEq(_settleRatio(active), 0);
    }

    function test_inRange_partialAfterMovingOut() public {
        _churn(3);
        warpAndRoll(defaultPolicy().cooldown);
        (int24 lower, int24 upper) = _rangeOutside(false);
        vm.prank(operator);
        hook.rebalance(active, lower, upper);
        // Someone else's liquidity keeps the pool tradable.
        (lower, upper) = rangeAround(spotTick(), 3000);
        vm.prank(operator);
        hook.rebalance(away, lower, upper);
        _churn(3);

        // Per-liquidity growth: the second phase (less liquidity in range) weighs more, so only bound it.
        uint256 bps = _settleRatio(active);
        assertGt(bps, 0);
        assertLt(bps, 10_000);
    }

    function test_inRange_unaffectedByPartialWithdraw() public {
        _churn(2);
        vm.startPrank(alice);
        hook.claimShares(active);
        hook.withdraw(active, hook.sharesOf(active, alice) / 3, 0, 0);
        vm.stopPrank();
        _churn(2);
        assertApproxEqAbs(_settleRatio(active), 10_000, 1);
    }

    function test_inRange_resetsEachEpoch() public {
        _churn(2);
        _settleRatio(active);
        assertEq(_settleRatio(active), 0, "no swaps in the new epoch");
    }

    function test_inRange_lensMatchesSettlement() public {
        (int24 lower, int24 upper) = _rangeOutside(true);
        vm.prank(operator);
        hook.rebalance(away, lower, upper);
        _churn(2);
        warpAndRoll(defaultPolicy().cooldown);
        (lower, upper) = rangeAround(spotTick(), 1200);
        vm.prank(operator);
        hook.rebalance(away, lower, upper);
        _churn(2);
        warpAndRoll(defaultPolicy().epochLength);
        uint256 lensBps = lens.getInRangeRatio(away);
        vm.recordLogs();
        hook.settleEpoch(away);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 bps;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == EPOCH_SETTLED && uint256(logs[i].topics[1]) == away) {
                (,,,,,, bps) = abi.decode(logs[i].data, (int24, uint256, uint256, uint256, uint256, uint256, uint256));
            }
        }
        assertGt(bps, 0);
        assertEq(lensBps, bps);
    }
}
