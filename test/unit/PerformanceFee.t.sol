// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.26;

import {AvalFixture} from "../utils/AvalFixture.sol";
import {AvalHook} from "../../src/AvalHook.sol";
import {PolicyLib} from "../../src/libraries/PolicyLib.sol";
import {PerformanceLib} from "../../src/libraries/PerformanceLib.sol";

/// @notice Performance fee: charged on value above the benchmark, paid in shares locked for one epoch, vested to the
///         owner after a clean epoch or burned (clawed back) if the next epoch underperforms beyond tolerance.
contract PerformanceFeeTest is AvalFixture {
    event PerformanceFeeCharged(uint256 indexed vaultId, uint64 indexed epoch, uint256 feeValue, uint256 shares);
    event FeeVested(uint256 indexed vaultId, address indexed owner, uint256 shares);
    event FeeClawedBack(uint256 indexed vaultId, uint256 shares);

    uint16 internal constant FEE_BPS = 2_000;

    address internal carol = makeAddr("carol");
    uint256 internal honest;
    /// @dev All-USDC vault, never deployed: beats the benchmark when ETH falls, trails it when ETH rises.
    uint256 internal usdcOnly;

    function setUp() public override {
        super.setUp();
        _fund(carol);
        honest = createDefaultVault();
        usdcOnly = _vaultWithFee(FEE_BPS);
        depositAs(alice, honest, 300_000e6, 100 ether);
        depositAs(bob, usdcOnly, 30_000e6, 0);
        warpAndRoll(defaultPolicy().epochLength);
        hook.settleEpoch(honest);
        hook.settleEpoch(usdcOnly);
        (int24 lower, int24 upper) = rangeAround(spotTick(), 6000);
        vm.prank(operator);
        hook.rebalance(honest, lower, upper);
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _vaultWithFee(uint16 feeBps) internal returns (uint256 id) {
        PolicyLib.Policy memory p = defaultPolicy();
        p.performanceFeeBps = feeBps;
        vm.prank(owner);
        id = hook.createVault(key, p, operator, DEFAULT_BOND, initSqrtPrice);
    }

    function _move(bool ethUp) internal {
        if (ethUp) swap(usdcIs0, 30_000e6);
        else swap(!usdcIs0, 10 ether);
        warpAndRoll(defaultPolicy().epochLength);
    }

    function _locked(uint256 id) internal view returns (uint256) {
        return lens.getVault(id).lockedFeeShares;
    }

    function _shareValue(uint256 id, address user) internal view returns (uint256) {
        return lens.getVaultValue(id) * hook.sharesOf(id, user) / lens.getVault(id).totalShares;
    }

    /// @dev Expected fee (value, shares) if the vault were settled now.
    function _expectedFee(uint256 id) internal view returns (uint256 feeValue, uint256 shares) {
        (uint256 bench, uint256 value) = lens.getPerformance(id);
        if (value <= bench) return (0, 0);
        feeValue = (value - bench) * FEE_BPS / 10_000;
        shares = PerformanceLib.feeShares(value - bench, FEE_BPS, value, lens.getVault(id).totalShares);
    }

    // ------------------------------------------------------------------
    // Charging
    // ------------------------------------------------------------------

    function test_fee_chargedWhenBeatingBenchmark() public {
        _move(false); // ETH down: the USDC-only vault beats the full-range benchmark
        (uint256 feeValue, uint256 feeShares) = _expectedFee(usdcOnly);
        assertGt(feeShares, 0);
        uint256 totalBefore = lens.getVault(usdcOnly).totalShares;
        uint256 bondBefore = lens.getVault(usdcOnly).bond;

        vm.expectEmit(true, true, false, true, address(hook));
        emit PerformanceFeeCharged(usdcOnly, 1, feeValue, feeShares);
        hook.settleEpoch(usdcOnly);

        AvalHook.Vault memory v = lens.getVault(usdcOnly);
        assertEq(v.lockedFeeShares, feeShares, "fee shares locked");
        assertEq(v.totalShares, totalBefore + feeShares, "fee shares count in total supply");
        assertEq(hook.sharesOf(usdcOnly, owner), 0, "not claimable yet");
        assertEq(v.bond, bondBefore, "no slash");
    }

    function test_fee_dilutesLpsByTheFeeValue() public {
        vm.prank(bob);
        hook.claimShares(usdcOnly);
        _move(false);
        (uint256 feeValue,) = _expectedFee(usdcOnly);
        uint256 bobBefore = _shareValue(usdcOnly, bob);
        hook.settleEpoch(usdcOnly);
        assertApproxEqAbs(bobBefore - _shareValue(usdcOnly, bob), feeValue, 2, "LPs pay exactly the fee");
    }

    function test_noFee_whenBelowBenchmark() public {
        _move(true); // ETH up: the USDC-only vault trails the benchmark
        hook.settleEpoch(usdcOnly);
        assertEq(_locked(usdcOnly), 0);
    }

    function test_noFee_whenFeeIsZero() public {
        uint256 noFee = _vaultWithFee(0);
        depositAs(carol, noFee, 20_000e6, 0);
        warpAndRoll(defaultPolicy().epochLength);
        hook.settleEpoch(noFee);
        _move(false);
        hook.settleEpoch(noFee);
        assertEq(_locked(noFee), 0);
    }

    function test_fee_queuedDepositorDoesNotPay() public {
        _move(false);
        depositAs(carol, usdcOnly, 10_000e6, 0);
        hook.settleEpoch(usdcOnly);
        vm.prank(carol);
        hook.claimShares(usdcOnly);
        assertApproxEqRel(_shareValue(usdcOnly, carol), 10_000e6, 1e12, "new LP enters after the fee");
    }

    // ------------------------------------------------------------------
    // Vesting and clawback
    // ------------------------------------------------------------------

    function test_fee_vestsAfterCleanEpoch() public {
        _move(false);
        hook.settleEpoch(usdcOnly);
        uint256 locked = _locked(usdcOnly);
        assertGt(locked, 0);

        warpAndRoll(defaultPolicy().epochLength); // flat epoch: on benchmark
        vm.expectEmit(true, true, false, true, address(hook));
        emit FeeVested(usdcOnly, owner, locked);
        hook.settleEpoch(usdcOnly);

        assertEq(hook.sharesOf(usdcOnly, owner), locked, "owner receives the fee shares");
        assertEq(_locked(usdcOnly), 0);
    }

    function test_fee_clawedBackWhenNextEpochUnderperforms() public {
        _move(false);
        hook.settleEpoch(usdcOnly);
        uint256 locked = _locked(usdcOnly);
        uint256 totalBefore = lens.getVault(usdcOnly).totalShares;
        uint256 bondBefore = lens.getVault(usdcOnly).bond;

        _move(true); // the next epoch trails the benchmark beyond tolerance
        vm.expectEmit(true, false, false, true, address(hook));
        emit FeeClawedBack(usdcOnly, locked);
        hook.settleEpoch(usdcOnly);

        AvalHook.Vault memory v = lens.getVault(usdcOnly);
        assertEq(hook.sharesOf(usdcOnly, owner), 0, "owner gets nothing");
        assertEq(v.lockedFeeShares, 0);
        assertEq(v.totalShares, totalBefore - locked, "locked shares burned");
        assertLt(v.bond, bondBefore, "and the bond is slashed as usual");
    }

    function test_fee_clawbackReturnsValueToLps() public {
        vm.prank(bob);
        hook.claimShares(usdcOnly);
        _move(false);
        hook.settleEpoch(usdcOnly);
        uint256 locked = _locked(usdcOnly);
        uint256 value = lens.getVaultValue(usdcOnly);
        uint256 lockedValue = value * locked / lens.getVault(usdcOnly).totalShares;

        _move(true);
        uint256 bobBefore = _shareValue(usdcOnly, bob);
        hook.settleEpoch(usdcOnly);
        // Bob gains the burned fee shares' value (plus the bond slash).
        assertGe(_shareValue(usdcOnly, bob), bobBefore + lockedValue * 99 / 100);
    }

    // ------------------------------------------------------------------
    // Policy bound
    // ------------------------------------------------------------------

    function test_revert_policy_feeAboveMax() public {
        PolicyLib.Policy memory p = defaultPolicy();
        p.performanceFeeBps = 3_001;
        vm.expectRevert(PolicyLib.InvalidPolicy.selector);
        hook.createVault(key, p, operator, DEFAULT_BOND, initSqrtPrice);
    }
}
