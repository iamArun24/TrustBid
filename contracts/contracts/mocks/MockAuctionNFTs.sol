// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/IERC721.sol";

/**
 * @title MockAuctionNFTs
 * @notice Adversarial NFT mocks used only by the AuctionHouse Hardhat tests.
 *         None of these are deployed by the protocol; they exist so the escrow
 *         and reentrancy paths of `createAuction` can be tested with a token
 *         contract that misbehaves.
 */

/// @dev An NFT contract that reports a successful transfer but never moves the token,
///      used to prove the post-transfer custody check reverts.
contract LyingTransferNFT {
    mapping(uint256 => address) private _owners;

    function setOwner(uint256 tokenId, address owner) external {
        _owners[tokenId] = owner;
    }

    function ownerOf(uint256 tokenId) external view returns (address) {
        return _owners[tokenId];
    }

    function getApproved(uint256) external pure returns (address) {
        return address(0);
    }

    function isApprovedForAll(address, address) external pure returns (bool) {
        return true;
    }

    function transferFrom(address, address, uint256) external {
        // Intentionally does nothing.
    }
}

/// @dev An NFT contract whose transferFrom re-enters `createAuction`, used to prove
///      the ReentrancyGuard on auction creation holds.
contract ReentrantNFT {
    address private _owner;
    address public auctionHouse;
    bytes public reentryCall;
    bool public reentrySucceeded;
    bytes public reentryReturnData;

    function setOwner(address owner) external {
        _owner = owner;
    }

    function setAuctionHouse(address target) external {
        auctionHouse = target;
    }

    function setReentryCall(bytes calldata data) external {
        reentryCall = data;
    }

    /// @dev Lets this mock approve an operator on an ERC-721 it holds, so the token it
    ///      re-enters with is approved exactly as a real seller's would be.
    function approveOn(address nft, address operator, uint256 tokenId) external {
        IERC721(nft).approve(operator, tokenId);
    }

    function ownerOf(uint256) external view returns (address) {
        return _owner;
    }

    function getApproved(uint256) external view returns (address) {
        return auctionHouse;
    }

    function isApprovedForAll(address, address) external pure returns (bool) {
        return true;
    }

    function transferFrom(address, address to, uint256) external {
        _owner = to;
        (bool ok, bytes memory returnData) = auctionHouse.call(reentryCall);
        reentrySucceeded = ok;
        reentryReturnData = returnData;
    }
}

/// @dev A deployed contract that does not implement ERC-721 at all.
contract NotAnNFT {
    function ping() external pure returns (bool) {
        return true;
    }
}
