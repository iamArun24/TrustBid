// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title AuctionHouse
 * @notice TrustBid Decentralized Auction Protocol with Commit-Reveal Bidding,
 *         ETH Escrow & Staking, Automatic Settlement, and Pull-Payment Refunds.
 *  */
contract AuctionHouse is ReentrancyGuard {
    enum AuctionStatus {
        ACTIVE,
        SETTLED,
        CANCELLED,
        DISPUTED
    }

    enum Phase {
        COMMIT,
        REVEAL,
        ENDED,
        SETTLED
    }

    struct Auction {
        uint256 auctionId;
        address seller;
        address nftAddress;
        uint256 tokenId;
        string metadataCID;
        uint256 startingPrice;
        uint256 minDeposit;
        uint256 commitDeadline;
        uint256 revealDeadline;
        address highestBidder;
        uint256 highestBid;
        AuctionStatus status;
    }

    struct BidCommitment {
        bytes32 commitment;
        uint256 deposit;
        bool revealed;
        uint256 revealedBid;
    }

    uint256 public nextAuctionId;
    mapping(uint256 => Auction) public auctions;
    mapping(uint256 => mapping(address => BidCommitment)) public commitments;
    mapping(uint256 => mapping(address => uint256)) public pendingReturns;

    /// @dev nftAddress => tokenId => id of the auction currently holding the token in escrow.
    ///      Zero means the token is not listed. Cleared when an auction is cancelled or settled.
    mapping(address => mapping(uint256 => uint256)) public activeAuctionForNFT;

    /// @notice Thrown when the NFT contract address is the zero address.
    error ZeroNFTAddress();

    /// @notice Thrown when the NFT contract address has no deployed code (EOA or wrong network).
    error NFTNotDeployed();

    /// @notice Thrown when the starting price is zero.
    error InvalidStartingPrice();

    /// @notice Thrown when the minimum bid deposit is zero.
    error InvalidMinDeposit();

    /// @notice Thrown when the commit phase duration is zero.
    error InvalidCommitDuration();

    /// @notice Thrown when the reveal phase duration is zero.
    error InvalidRevealDuration();

    /// @notice Thrown when the metadata CID is empty or whitespace only.
    error EmptyMetadataCID();

    /// @notice Thrown when the caller does not own the token being listed.
    error NotTokenOwner();

    /// @notice Thrown when AuctionHouse is neither the approved operator nor approved for the token.
    error NFTNotApproved();

    /// @notice Thrown when the token is already escrowed by an active auction.
    error NFTAlreadyListed();

    /// @notice Thrown when the token is not held by this contract after the escrow transfer.
    error NFTNotEscrowed();

    event AuctionCreated(
        uint256 indexed auctionId,
        address indexed seller,
        address indexed nftAddress,
        uint256 tokenId,
        uint256 startingPrice,
        uint256 commitDeadline,
        uint256 revealDeadline,
        string metadataCID
    );
    event BidCommitted(uint256 indexed auctionId, address indexed bidder, bytes32 commitment, uint256 deposit);
    event BidRevealed(uint256 indexed auctionId, address indexed bidder, uint256 bidAmount);
    event WinnerSelected(uint256 indexed auctionId, address indexed winner, uint256 winningBid);
    event PaymentReleased(uint256 indexed auctionId, address indexed seller, uint256 amount);
    event AssetTransferred(uint256 indexed auctionId, address indexed from, address indexed to, uint256 tokenId);
    event DepositRefunded(uint256 indexed auctionId, address indexed bidder, uint256 amount);
    event DepositSlashed(uint256 indexed auctionId, address indexed bidder, uint256 amount);

    /**
     * @notice Create an auction and transfer AssetNFT into contract escrow.
     */
    function createAuction(
        address nftAddress,
        uint256 tokenId,
        uint256 startingPrice,
        uint256 minDeposit,
        uint256 commitDuration,
        uint256 revealDuration,
        string calldata metadataCID
    ) external nonReentrant returns (uint256 auctionId) {
        // 1. Validate inputs before touching any external contract.
        if (nftAddress == address(0)) revert ZeroNFTAddress();
        if (nftAddress.code.length == 0) revert NFTNotDeployed();
        if (startingPrice == 0) revert InvalidStartingPrice();
        if (minDeposit == 0) revert InvalidMinDeposit();
        if (commitDuration == 0) revert InvalidCommitDuration();
        if (revealDuration == 0) revert InvalidRevealDuration();
        if (!_hasNonWhitespace(bytes(metadataCID))) revert EmptyMetadataCID();

        // 2. The token must be listed once, by its owner, with escrow already approved.
        if (activeAuctionForNFT[nftAddress][tokenId] != 0) revert NFTAlreadyListed();

        IERC721 nft = IERC721(nftAddress);
        if (nft.ownerOf(tokenId) != msg.sender) revert NotTokenOwner();

        bool approved = nft.getApproved(tokenId) == address(this) ||
            nft.isApprovedForAll(msg.sender, address(this));
        if (!approved) revert NFTNotApproved();

        // 3. Escrow first: the token is pulled into this contract before any auction state is
        //    written, so a failed or lying transfer reverts the whole call and leaves no record.
        nft.transferFrom(msg.sender, address(this), tokenId);
        if (nft.ownerOf(tokenId) != address(this)) revert NFTNotEscrowed();

        // 4. Effects: one id from the existing counter, deadlines derived from the current block.
        auctionId = ++nextAuctionId;
        uint256 commitDeadline = block.timestamp + commitDuration;
        uint256 revealDeadline = commitDeadline + revealDuration;

        auctions[auctionId] = Auction({
            auctionId: auctionId,
            seller: msg.sender,
            nftAddress: nftAddress,
            tokenId: tokenId,
            metadataCID: metadataCID,
            startingPrice: startingPrice,
            minDeposit: minDeposit,
            commitDeadline: commitDeadline,
            revealDeadline: revealDeadline,
            highestBidder: address(0),
            highestBid: 0,
            status: AuctionStatus.ACTIVE
        });
        activeAuctionForNFT[nftAddress][tokenId] = auctionId;

        emit AuctionCreated(
            auctionId,
            msg.sender,
            nftAddress,
            tokenId,
            startingPrice,
            commitDeadline,
            revealDeadline,
            metadataCID
        );
    }

    /**
     * @dev Checks that a UTF-8 byte sequence contains at least one non-whitespace ASCII character.
     */
    function _hasNonWhitespace(bytes calldata data) private pure returns (bool) {
        uint256 len = data.length;
        for (uint256 i = 0; i < len; ) {
            bytes1 b = data[i];
            if (b != 0x20 && b != 0x09 && b != 0x0A && b != 0x0D) {
                return true;
            }
            unchecked {
                ++i;
            }
        }
        return false;
    }

    /**
     * @notice Return current auction phase (COMMIT, REVEAL, ENDED, SETTLED).
     */
    function getPhase(uint256 auctionId) public view returns (Phase) {
        Auction storage a = auctions[auctionId];
        require(a.seller != address(0), "Auction does not exist");
        if (a.status == AuctionStatus.SETTLED) return Phase.SETTLED;
        if (block.timestamp < a.commitDeadline) return Phase.COMMIT;
        if (block.timestamp < a.revealDeadline) return Phase.REVEAL;
        return Phase.ENDED;
    }

    /**
     * @notice Return total auctions created.
     */
    function getAuctionCount() external view returns (uint256) {
        return nextAuctionId;
    }

    /**
     * @notice Submit hidden bid commitment keccak256(bidAmount, secret, msg.sender) with deposit.
     */
    function commitBid(uint256 auctionId, bytes32 commitment) external payable {
        // Pending: Enforce Phase.COMMIT, msg.value >= minDeposit, single commit per bidder
        revert("Not implemented yet");
    }

    /**
     * @notice Reveal bidAmount & secret; verify hash and escrowed ETH.
     */
    function revealBid(uint256 auctionId, uint256 bidAmount, string calldata secret) external payable {
        // Pending: Enforce Phase.REVEAL, verify hash, update highestBidder & pendingReturns
        revert("Not implemented yet");
    }

    /**
     * @notice Slash deposit of an unrevealed bidder after Phase.ENDED.
     */
    function slashUnrevealed(uint256 auctionId, address bidder) external nonReentrant {
        // Pending: Require Phase.ENDED, !c.revealed, c.deposit > 0, forfeit deposit, emit DepositSlashed
        revert("Not implemented yet");
    }

    /**
     * @notice Settle winner payout + NFT transfer (or return NFT on zero valid bids).
     */
    function settleAuction(uint256 auctionId) external nonReentrant {
        // Pending: Enforce Phase.ENDED, CEI pattern, transfer NFT & ETH
        revert("Not implemented yet");
    }

    /**
     * @notice Pull-payment refund withdrawal for non-winning bidders.
     */
    function withdrawRefund(uint256 auctionId) external nonReentrant {
        // Pending: Zero pendingReturns[auctionId][msg.sender] before ETH transfer
        revert("Not implemented yet");
    }
}
