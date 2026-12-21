const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("SealAnchor", () => {
  const ws = ethers.id("workspace-a");
  const root = ethers.id("root-1");
  let anchor, owner, sealer, stranger;

  beforeEach(async () => {
    [owner, sealer, stranger] = await ethers.getSigners();
    anchor = await (await ethers.getContractFactory("SealAnchor")).deploy();
    await anchor.registerWorkspace(ws, sealer.address);
  });

  it("stores a root written by the sealer and reads it back", async () => {
    await expect(anchor.connect(sealer).anchorRoot(ws, 3600, root, 7)).to.emit(anchor, "RootAnchored").withArgs(ws, 3600, root, 7);
    const [r, n] = await anchor.getRoot(ws, 3600);
    expect(r).to.equal(root);
    expect(n).to.equal(7);
  });

  it("rejects anchoring by anyone but the sealer, including the owner", async () => {
    await expect(anchor.connect(stranger).anchorRoot(ws, 3600, root, 1)).to.be.revertedWithCustomError(anchor, "NotSealer");
    await expect(anchor.connect(owner).anchorRoot(ws, 3600, root, 1)).to.be.revertedWithCustomError(anchor, "NotSealer");
  });

  it("never overwrites a period", async () => {
    await anchor.connect(sealer).anchorRoot(ws, 3600, root, 1);
    await expect(anchor.connect(sealer).anchorRoot(ws, 3600, ethers.id("root-2"), 1)).to.be.revertedWithCustomError(anchor, "AlreadyAnchored");
  });

  it("lets only the owner rotate the sealer, and the old key stops working", async () => {
    await expect(anchor.connect(stranger).rotateSealer(ws, stranger.address)).to.be.revertedWithCustomError(anchor, "NotOwner");
    await expect(anchor.connect(owner).rotateSealer(ws, stranger.address)).to.emit(anchor, "SealerRotated").withArgs(ws, sealer.address, stranger.address);
    await expect(anchor.connect(sealer).anchorRoot(ws, 7200, root, 1)).to.be.revertedWithCustomError(anchor, "NotSealer");
    await anchor.connect(stranger).anchorRoot(ws, 7200, root, 1);
  });

  it("refuses a taken workspace and zero values", async () => {
    await expect(anchor.connect(stranger).registerWorkspace(ws, stranger.address)).to.be.revertedWithCustomError(anchor, "WorkspaceTaken");
    await expect(anchor.connect(sealer).anchorRoot(ws, 1, ethers.ZeroHash, 1)).to.be.revertedWithCustomError(anchor, "ZeroValue");
    await expect(anchor.connect(sealer).anchorRoot(ws, 1, root, 0)).to.be.revertedWithCustomError(anchor, "ZeroValue");
  });
});
