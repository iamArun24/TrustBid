const { expect } = require("chai");
const { ethers } = require("hardhat");

const CID = "ipfs://QmTrustBidAuctionMetadataCID0001";
const HOUR = 3600n;

async function deployFixture() {
  const [deployer, seller, bidder, other] = await ethers.getSigners();

  const AssetNFT = await ethers.getContractFactory("AssetNFT");
  const nft = await AssetNFT.deploy();
  await nft.waitForDeployment();

  const AuctionHouse = await ethers.getContractFactory("AuctionHouse");
  const auctionHouse = await AuctionHouse.deploy();
  await auctionHouse.waitForDeployment();

  return { nft, auctionHouse, deployer, seller, bidder, other };
}

async function mintTo(nft, to, uri = CID) {
  await (await nft.mintAsset(to, uri)).wait();
  return await nft.totalMinted();
}

async function blockTimeOf(tx) {
  const receipt = await tx.wait();
  const block = await ethers.provider.getBlock(receipt.blockNumber);
  return BigInt(block.timestamp);
}

describe("AuctionHouse", function () {
  describe("createAuction — deployment baseline", function () {
    it("Starts with no auctions and a zero counter", async function () {
      const { auctionHouse } = await deployFixture();
      expect(await auctionHouse.getAuctionCount()).to.equal(0);
      expect(await auctionHouse.nextAuctionId()).to.equal(0);
    });
  });

  describe("createAuction — happy path", function () {
    it("Creates an auction, returns its id, and escrows the seller's NFT", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const tokenId = await mintTo(nft, seller.address);
      await (await nft.connect(seller).approve(await auctionHouse.getAddress(), tokenId)).wait();

      const houseAddress = await auctionHouse.getAddress();
      const args = [await nft.getAddress(), tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID];

      const returnedId = await auctionHouse.connect(seller).createAuction.staticCall(...args);
      expect(returnedId).to.equal(1);

      await (await auctionHouse.connect(seller).createAuction(...args)).wait();

      expect(await auctionHouse.nextAuctionId()).to.equal(1);
      expect(await auctionHouse.getAuctionCount()).to.equal(1);
      expect(await nft.ownerOf(tokenId)).to.equal(houseAddress);
      expect(await auctionHouse.activeAuctionForNFT(await nft.getAddress(), tokenId)).to.equal(1);
    });

    it("Stores every auction field with the values supplied by the seller", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const tokenId = await mintTo(nft, seller.address);
      const nftAddress = await nft.getAddress();
      await (await nft.connect(seller).approve(await auctionHouse.getAddress(), tokenId)).wait();

      await (
        await auctionHouse
          .connect(seller)
          .createAuction(nftAddress, tokenId, ethers.parseEther("2.5"), ethers.parseEther("0.25"), 7200n, 3600n, CID)
      ).wait();

      const auction = await auctionHouse.auctions(1);
      expect(auction.auctionId).to.equal(1);
      expect(auction.seller).to.equal(seller.address);
      expect(auction.nftAddress).to.equal(nftAddress);
      expect(auction.tokenId).to.equal(tokenId);
      expect(auction.metadataCID).to.equal(CID);
      expect(auction.startingPrice).to.equal(ethers.parseEther("2.5"));
      expect(auction.minDeposit).to.equal(ethers.parseEther("0.25"));
      expect(auction.highestBidder).to.equal(ethers.ZeroAddress);
      expect(auction.highestBid).to.equal(0);
      expect(auction.status).to.equal(0); // AuctionStatus.ACTIVE
    });

    it("Derives commit and reveal deadlines from the block timestamp", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const tokenId = await mintTo(nft, seller.address);
      await (await nft.connect(seller).approve(await auctionHouse.getAddress(), tokenId)).wait();

      const tx = await auctionHouse
        .connect(seller)
        .createAuction(await nft.getAddress(), tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), 7200n, 3600n, CID);
      const minedAt = await blockTimeOf(tx);

      const auction = await auctionHouse.auctions(1);
      expect(auction.commitDeadline).to.equal(minedAt + 7200n);
      expect(auction.revealDeadline).to.equal(minedAt + 7200n + 3600n);
      expect(await auctionHouse.getPhase(1)).to.equal(0); // Phase.COMMIT
    });

    it("Emits AuctionCreated with the auction details", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const tokenId = await mintTo(nft, seller.address);
      const nftAddress = await nft.getAddress();
      await (await nft.connect(seller).approve(await auctionHouse.getAddress(), tokenId)).wait();

      const tx = await auctionHouse
        .connect(seller)
        .createAuction(nftAddress, tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID);
      const minedAt = await blockTimeOf(tx);

      await expect(tx)
        .to.emit(auctionHouse, "AuctionCreated")
        .withArgs(1, seller.address, nftAddress, tokenId, ethers.parseEther("1"), minedAt + HOUR, minedAt + HOUR + HOUR, CID);
    });

    it("Assigns sequential unique ids across auctions from different sellers", async function () {
      const { nft, auctionHouse, seller, bidder, other } = await deployFixture();
      const houseAddress = await auctionHouse.getAddress();
      const nftAddress = await nft.getAddress();

      for (const [signer, expectedId] of [[seller, 1], [bidder, 2], [other, 3]]) {
        const tokenId = await mintTo(nft, signer.address);
        await (await nft.connect(signer).approve(houseAddress, tokenId)).wait();
        await (
          await auctionHouse
            .connect(signer)
            .createAuction(nftAddress, tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)
        ).wait();
        expect((await auctionHouse.auctions(expectedId)).seller).to.equal(signer.address);
      }

      expect(await auctionHouse.getAuctionCount()).to.equal(3);
    });

    it("Accepts a global operator approval (setApprovalForAll) as well as a per-token approval", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const houseAddress = await auctionHouse.getAddress();
      const tokenId = await mintTo(nft, seller.address);
      await (await nft.connect(seller).setApprovalForAll(houseAddress, true)).wait();

      await (
        await auctionHouse
          .connect(seller)
          .createAuction(await nft.getAddress(), tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)
      ).wait();

      expect(await nft.ownerOf(tokenId)).to.equal(houseAddress);
    });
  });

  describe("createAuction — duplicate listing protection", function () {
    it("Rejects a second listing of the same token while the first is active", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const houseAddress = await auctionHouse.getAddress();
      const nftAddress = await nft.getAddress();
      const tokenId = await mintTo(nft, seller.address);
      await (await nft.connect(seller).approve(houseAddress, tokenId)).wait();

      await (await auctionHouse.connect(seller).createAuction(nftAddress, tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)).wait();

      await expect(
        auctionHouse.connect(seller).createAuction(nftAddress, tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)
      )
        .to.be.revertedWithCustomError(auctionHouse, "NFTAlreadyListed")
        .withArgs();

      expect(await auctionHouse.getAuctionCount()).to.equal(1);
    });

    it("Rejects a third party trying to list an already escrowed token", async function () {
      const { nft, auctionHouse, seller, bidder } = await deployFixture();
      const houseAddress = await auctionHouse.getAddress();
      const nftAddress = await nft.getAddress();
      const tokenId = await mintTo(nft, seller.address);
      await (await nft.connect(seller).approve(houseAddress, tokenId)).wait();
      await (await auctionHouse.connect(seller).createAuction(nftAddress, tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)).wait();

      await expect(
        auctionHouse.connect(bidder).createAuction(nftAddress, tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTAlreadyListed");
    });
  });

  describe("createAuction — input validation", function () {
    let ctx;
    let notAnNftAddress;

    beforeEach(async function () {
      ctx = await deployFixture();
      ctx.tokenId = await mintTo(ctx.nft, ctx.seller.address);
      ctx.nftAddress = await ctx.nft.getAddress();
      ctx.houseAddress = await ctx.auctionHouse.getAddress();
      await (await ctx.nft.connect(ctx.seller).approve(ctx.houseAddress, ctx.tokenId)).wait();

      const NotAnNFT = await ethers.getContractFactory("NotAnNFT");
      const notAnNft = await NotAnNFT.deploy();
      await notAnNft.waitForDeployment();
      notAnNftAddress = await notAnNft.getAddress();
    });

    function create(overrides = {}) {
      const args = {
        nftAddress: ctx.nftAddress,
        tokenId: ctx.tokenId,
        startingPrice: ethers.parseEther("1"),
        minDeposit: ethers.parseEther("0.1"),
        commitDuration: HOUR,
        revealDuration: HOUR,
        metadataCID: CID,
        ...overrides,
      };
      return ctx.auctionHouse
        .connect(ctx.seller)
        .createAuction(args.nftAddress, args.tokenId, args.startingPrice, args.minDeposit, args.commitDuration, args.revealDuration, args.metadataCID);
    }

    it("Rejects the zero address as the NFT contract", async function () {
      await expect(create({ nftAddress: ethers.ZeroAddress })).to.be.revertedWithCustomError(ctx.auctionHouse, "ZeroNFTAddress");
    });

    it("Rejects an address with no deployed code (EOA)", async function () {
      await expect(create({ nftAddress: ctx.deployer.address })).to.be.revertedWithCustomError(ctx.auctionHouse, "NFTNotDeployed");
    });

    it("Reverts for a deployed contract that is not ERC-721", async function () {
      await expect(create({ nftAddress: notAnNftAddress })).to.be.reverted;
    });

    it("Rejects a zero starting price", async function () {
      await expect(create({ startingPrice: 0n })).to.be.revertedWithCustomError(ctx.auctionHouse, "InvalidStartingPrice");
    });

    it("Rejects a zero minimum deposit", async function () {
      await expect(create({ minDeposit: 0n })).to.be.revertedWithCustomError(ctx.auctionHouse, "InvalidMinDeposit");
    });

    it("Rejects a zero commit duration", async function () {
      await expect(create({ commitDuration: 0n })).to.be.revertedWithCustomError(ctx.auctionHouse, "InvalidCommitDuration");
    });

    it("Rejects a zero reveal duration", async function () {
      await expect(create({ revealDuration: 0n })).to.be.revertedWithCustomError(ctx.auctionHouse, "InvalidRevealDuration");
    });

    it("Rejects an empty metadata CID", async function () {
      await expect(create({ metadataCID: "" })).to.be.revertedWithCustomError(ctx.auctionHouse, "EmptyMetadataCID");
    });

    it("Rejects a whitespace-only metadata CID", async function () {
      await expect(create({ metadataCID: "   \n\t  " })).to.be.revertedWithCustomError(ctx.auctionHouse, "EmptyMetadataCID");
    });

    it("Leaves no auction record and keeps the NFT with the seller after a rejected call", async function () {
      await expect(create({ startingPrice: 0n })).to.be.revertedWithCustomError(ctx.auctionHouse, "InvalidStartingPrice");

      expect(await ctx.auctionHouse.getAuctionCount()).to.equal(0);
      expect(await ctx.nft.ownerOf(ctx.tokenId)).to.equal(ctx.seller.address);
      expect(await ctx.auctionHouse.activeAuctionForNFT(ctx.nftAddress, ctx.tokenId)).to.equal(0);
    });
  });

  describe("createAuction — ownership and approval", function () {
    it("Rejects a caller who does not own the token", async function () {
      const { nft, auctionHouse, seller, bidder } = await deployFixture();
      const tokenId = await mintTo(nft, seller.address);

      await expect(
        auctionHouse.connect(bidder).createAuction(await nft.getAddress(), tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NotTokenOwner");
    });

    it("Rejects a seller who has not approved AuctionHouse for the token", async function () {
      const { nft, auctionHouse, seller } = await deployFixture();
      const tokenId = await mintTo(nft, seller.address);

      await expect(
        auctionHouse.connect(seller).createAuction(await nft.getAddress(), tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");
    });

    it("Rejects an approval granted to a different operator", async function () {
      const { nft, auctionHouse, seller, bidder } = await deployFixture();
      const tokenId = await mintTo(nft, seller.address);
      await (await nft.connect(seller).approve(bidder.address, tokenId)).wait();

      await expect(
        auctionHouse.connect(seller).createAuction(await nft.getAddress(), tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");
    });

    it("Rejects a former owner who transferred the token away", async function () {
      const { nft, auctionHouse, seller, other } = await deployFixture();
      const houseAddress = await auctionHouse.getAddress();
      const tokenId = await mintTo(nft, seller.address);
      await (await nft.connect(seller).approve(houseAddress, tokenId)).wait();
      await (await nft.connect(seller).transferFrom(seller.address, other.address, tokenId)).wait();

      await expect(
        auctionHouse.connect(seller).createAuction(await nft.getAddress(), tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NotTokenOwner");
    });

    it("Lets a new owner list a token they received, permissionlessly", async function () {
      const { nft, auctionHouse, seller, other } = await deployFixture();
      const houseAddress = await auctionHouse.getAddress();
      const tokenId = await mintTo(nft, seller.address);
      await (await nft.connect(seller).transferFrom(seller.address, other.address, tokenId)).wait();
      await (await nft.connect(other).approve(houseAddress, tokenId)).wait();

      await (await auctionHouse.connect(other).createAuction(await nft.getAddress(), tokenId, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)).wait();

      expect((await auctionHouse.auctions(1)).seller).to.equal(other.address);
      expect(await nft.ownerOf(tokenId)).to.equal(houseAddress);
    });
  });

  describe("createAuction — escrow integrity", function () {
    it("Reverts when the NFT contract reports a transfer it did not make", async function () {
      const { auctionHouse, seller } = await deployFixture();
      const LyingTransferNFT = await ethers.getContractFactory("LyingTransferNFT");
      const lying = await LyingTransferNFT.deploy();
      await lying.waitForDeployment();
      await (await lying.setOwner(7, seller.address)).wait();

      await expect(
        auctionHouse.connect(seller).createAuction(await lying.getAddress(), 7, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotEscrowed");

      expect(await auctionHouse.getAuctionCount()).to.equal(0);
    });

    it("Blocks a reentrant createAuction from the NFT's transferFrom", async function () {
      const { auctionHouse, seller } = await deployFixture();
      const houseAddress = await auctionHouse.getAddress();

      // A second, real NFT that the mock itself will own and approve, so the reentrant
      // createAuction below is valid in every respect except the reentrancy guard.
      const AssetNFT = await ethers.getContractFactory("AssetNFT");
      const secondNft = await AssetNFT.deploy();
      await secondNft.waitForDeployment();
      await (await secondNft.mintAsset(seller.address, CID)).wait();
      const secondTokenId = await secondNft.totalMinted();

      const ReentrantNFT = await ethers.getContractFactory("ReentrantNFT");
      const reentrant = await ReentrantNFT.deploy();
      await reentrant.waitForDeployment();
      const mockAddress = await reentrant.getAddress();

      await (await secondNft.connect(seller).transferFrom(seller.address, mockAddress, secondTokenId)).wait();
      await (await reentrant.approveOn(await secondNft.getAddress(), houseAddress, secondTokenId)).wait();

      await (await reentrant.setOwner(seller.address)).wait();
      await (await reentrant.setAuctionHouse(houseAddress)).wait();

      const reentryCall = auctionHouse.interface.encodeFunctionData("createAuction", [
        await secondNft.getAddress(),
        secondTokenId,
        ethers.parseEther("1"),
        ethers.parseEther("0.1"),
        HOUR,
        HOUR,
        CID,
      ]);
      await (await reentrant.setReentryCall(reentryCall)).wait();

      await (await auctionHouse.connect(seller).createAuction(mockAddress, 1, ethers.parseEther("1"), ethers.parseEther("0.1"), HOUR, HOUR, CID)).wait();

      // The inner call owns and is approved for the token it lists, so the only thing that
      // can stop it is the guard: it must revert with ReentrancyGuardReentrantCall, not
      // with NotTokenOwner/NFTNotApproved, and it must not create a second auction.
      expect(await reentrant.reentrySucceeded()).to.equal(false);
      expect(await reentrant.reentryReturnData()).to.equal(
        auctionHouse.interface.getError("ReentrancyGuardReentrantCall").selector
      );
      expect(await auctionHouse.getAuctionCount()).to.equal(1);
      expect(await secondNft.ownerOf(secondTokenId)).to.equal(mockAddress);
    });
  });
});
