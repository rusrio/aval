// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.26;

import {AvalFixture} from "../utils/AvalFixture.sol";
import {AvalHook} from "../../src/AvalHook.sol";

/// @notice The owner changes the operator through a proposal that becomes executable after one full epoch
///         (vault.epoch >= proposalEpoch + 2), so LPs can see it coming and withdraw.
contract OperatorChangeTest is AvalFixture {
    event OperatorChangeProposed(uint256 indexed vaultId, address indexed newOperator, uint64 epoch);
    event OperatorChangeCancelled(uint256 indexed vaultId);
    event OperatorChanged(uint256 indexed vaultId, address indexed oldOperator, address indexed newOperator);

    address internal newOperator = makeAddr("newOperator");
    uint256 internal id;

    function setUp() public override {
        super.setUp();
        id = createDefaultVault();
        depositAs(alice, id, 30_000e6, 10 ether);
        settleAfterEpoch(id); // epoch 1, oracle warm
    }

    function _propose() internal {
        vm.prank(owner);
        hook.proposeOperator(id, newOperator);
    }

    function _execute() internal {
        vm.prank(owner);
        hook.executeOperatorChange(id);
    }

    function _rebalanceAs(address who) internal {
        warpAndRoll(defaultPolicy().cooldown);
        (int24 lower, int24 upper) = rangeAround(spotTick(), 1200);
        vm.prank(who);
        hook.rebalance(id, lower, upper);
    }

    function test_propose_storesPendingAndEmits() public {
        vm.expectEmit(true, true, false, true, address(hook));
        emit OperatorChangeProposed(id, newOperator, 1);
        _propose();
        AvalHook.Vault memory v = lens.getVault(id);
        assertEq(v.pendingOperator, newOperator);
        assertEq(v.operatorChangeEpoch, 1);
        assertEq(v.operator, operator, "unchanged until executed");
    }

    function test_revert_propose_onlyOwner() public {
        vm.prank(alice);
        vm.expectRevert(AvalHook.OnlyOwner.selector);
        hook.proposeOperator(id, newOperator);
    }

    function test_revert_propose_zeroAddress() public {
        vm.prank(owner);
        vm.expectRevert(AvalHook.ZeroAddress.selector);
        hook.proposeOperator(id, address(0));
    }

    function test_execute_afterOneFullEpoch() public {
        _propose();
        vm.prank(owner);
        vm.expectRevert(AvalHook.OperatorChangeLocked.selector);
        hook.executeOperatorChange(id);

        settleAfterEpoch(id); // closes the proposal epoch
        vm.prank(owner);
        vm.expectRevert(AvalHook.OperatorChangeLocked.selector);
        hook.executeOperatorChange(id);

        settleAfterEpoch(id); // one full epoch elapsed
        vm.expectEmit(true, true, true, true, address(hook));
        emit OperatorChanged(id, operator, newOperator);
        _execute();

        AvalHook.Vault memory v = lens.getVault(id);
        assertEq(v.operator, newOperator);
        assertEq(v.pendingOperator, address(0));
    }

    function test_oldOperatorActsDuringDelay_newOneAfter() public {
        _propose();
        _rebalanceAs(operator);
        settleAfterEpoch(id);
        settleAfterEpoch(id);
        _execute();

        _rebalanceAs(newOperator);
        warpAndRoll(defaultPolicy().cooldown);
        (int24 lower, int24 upper) = rangeAround(spotTick(), 1200);
        vm.prank(operator);
        vm.expectRevert(AvalHook.OnlyOperator.selector);
        hook.rebalance(id, lower, upper);
    }

    function test_newProposalResetsDelay() public {
        _propose();
        settleAfterEpoch(id);
        vm.prank(owner);
        hook.proposeOperator(id, bob);
        settleAfterEpoch(id);
        vm.prank(owner);
        vm.expectRevert(AvalHook.OperatorChangeLocked.selector);
        hook.executeOperatorChange(id);
        settleAfterEpoch(id);
        _execute();
        assertEq(lens.getVault(id).operator, bob);
    }

    function test_cancel() public {
        _propose();
        vm.expectEmit(true, false, false, false, address(hook));
        emit OperatorChangeCancelled(id);
        vm.prank(owner);
        hook.cancelOperatorChange(id);
        settleAfterEpoch(id);
        settleAfterEpoch(id);
        vm.prank(owner);
        vm.expectRevert(AvalHook.NoOperatorChange.selector);
        hook.executeOperatorChange(id);
    }

    function test_revert_execute_onlyOwner() public {
        _propose();
        settleAfterEpoch(id);
        settleAfterEpoch(id);
        vm.prank(newOperator);
        vm.expectRevert(AvalHook.OnlyOwner.selector);
        hook.executeOperatorChange(id);
    }
}
