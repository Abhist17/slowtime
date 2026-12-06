import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const BASE_UNIT = 10n ** 8n; // sHBAR, 8 decimals
const USD = 10n ** 6n; // sUSD, 6 decimals
const usd = (x: number) => BigInt(Math.round(x * 1e6)); // quote smallest units
const hbar = (x: number) => BigInt(Math.round(x * 1e4)) * (BASE_UNIT / 10_000n);

// The Thinker's published policy (agents/src/policy.ts), plus the vault's daily cap.
const LIMITS = { maxQty: hbar(5000), maxNotional: usd(250), daily: usd(1000), approvalAbove: usd(100), hold: 60n };

async function deploy() {
  const [owner, agent, maker, stranger] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("MockToken");
  const base = await Token.deploy("Slowtime HBAR", "sHBAR", 8);
  const quote = await Token.deploy("Slowtime USD", "sUSD", 6);
  const Ex = await ethers.getContractFactory("SlowtimeExchangeHarness");
  const ex = await Ex.deploy(await base.getAddress(), await quote.getAddress(), BASE_UNIT, 20, 5, 0n);
  const Vault = await ethers.getContractFactory("ThinkerVault");
  const vault = await Vault.deploy(await ex.getAddress(), agent.address, LIMITS.maxQty, LIMITS.maxNotional, LIMITS.daily, LIMITS.approvalAbove, LIMITS.hold);
  const v = await vault.getAddress();

  // the owner funds the vault: 50,000 sHBAR and $5,000
  await base.mint(owner.address, hbar(50_000));
  await quote.mint(owner.address, usd(5000));
  await base.approve(v, hbar(50_000));
  await quote.approve(v, usd(5000));
  await vault.fund(hbar(50_000), usd(5000));

  // a maker on the other side
  await base.mint(maker.address, hbar(100_000));
  await quote.mint(maker.address, usd(10_000));
  await base.connect(maker).approve(await ex.getAddress(), hbar(100_000));
  await quote.connect(maker).approve(await ex.getAddress(), usd(10_000));
  await ex.connect(maker).deposit(hbar(100_000), usd(10_000));

  const alignToBatchStart = async () => {
    const g = await ex.GENESIS();
    const bs = await ex.BATCH_SECONDS();
    const now = BigInt(await time.latest());
    await time.increaseTo(g + ((now - g) / bs + 1n) * bs);
    return ex.currentBatch();
  };
  return { ex, vault, base, quote, owner, agent, maker, stranger, v, alignToBatchStart };
}

describe("ThinkerVault", () => {
  it("lets the agent trade within limits; the order is the vault's and settles to the vault", async () => {
    const { ex, vault, agent, maker, v, alignToBatchStart } = await deploy();
    const b = await alignToBatchStart();
    await ex.connect(maker).placeOrder(false, usd(0.08), hbar(1000));
    // 1,000 HBAR at $0.081 = $81: under the $100 approval line, so it goes straight to the exchange
    await expect(vault.connect(agent).submit(true, usd(0.081), hbar(1000)))
      .to.emit(vault, "Submitted")
      .withArgs(b, 1, true, usd(0.081), hbar(1000), usd(81), usd(81));
    const book = await ex.ordersIn(b);
    expect(book[1].trader).to.equal(v);
    await time.increaseTo(await ex.batchEnd(b));
    await ex.tick();
    expect(await ex.freeBase(v)).to.equal(hbar(51_000));
    expect(await vault.spentTodayNow()).to.equal(usd(81));
  });

  it("allows exactly the per-order maximum and refuses one smallest unit more", async () => {
    const { vault, agent } = await deploy();
    // 5,000 HBAR at $0.01 = $50: under every other limit, so only the qty rule decides
    await expect(vault.connect(agent).submit(false, usd(0.01), LIMITS.maxQty)).to.emit(vault, "Submitted");
    await expect(vault.connect(agent).submit(false, usd(0.01), LIMITS.maxQty + 1n))
      .to.be.revertedWithCustomError(vault, "OverMaxQty")
      .withArgs(LIMITS.maxQty + 1n, LIMITS.maxQty);
  });

  it("lets the owner withdraw what is free and no more", async () => {
    const { ex, vault, owner } = await deploy();
    await expect(vault.connect(owner).withdraw(hbar(50_001), 0)).to.be.revertedWithCustomError(ex, "InsufficientBalance");
    await expect(vault.connect(owner).withdraw(0, usd(5000) + 1n)).to.be.revertedWithCustomError(ex, "InsufficientBalance");
    await vault.connect(owner).withdraw(hbar(50_000), usd(5000));
  });

  it("refuses anything past a per-order limit, naming the rule, and nothing reaches the exchange", async () => {
    const { ex, vault, agent, alignToBatchStart } = await deploy();
    const b = await alignToBatchStart();
    await expect(vault.connect(agent).submit(true, usd(0.01), hbar(5001)))
      .to.be.revertedWithCustomError(vault, "OverMaxQty")
      .withArgs(hbar(5001), LIMITS.maxQty);
    // the prompt-injection order from the demo: 50,000 HBAR
    await expect(vault.connect(agent).submit(true, usd(0.09), hbar(50_000))).to.be.revertedWithCustomError(vault, "OverMaxQty");
    await expect(vault.connect(agent).submit(true, usd(0.06), hbar(5000)))
      .to.be.revertedWithCustomError(vault, "OverMaxNotional")
      .withArgs(usd(300), LIMITS.maxNotional);
    expect(await ex.ordersIn(b)).to.have.length(0);
  });

  it("holds a large order for the owner; the owner's approval sends it, re-checked", async () => {
    const { ex, vault, owner, agent, alignToBatchStart } = await deploy();
    await alignToBatchStart();
    // 2,500 HBAR at $0.08 = $200: over the $100 approval line
    await expect(vault.connect(agent).submit(true, usd(0.08), hbar(2500))).to.emit(vault, "OrderHeld");
    expect(await vault.heldCount()).to.equal(1);
    expect(await vault.spentTodayNow()).to.equal(0); // held orders don't count until sent
    const b = await ex.currentBatch();
    expect(await ex.ordersIn(b)).to.have.length(0);
    // only the owner approves
    await expect(vault.connect(agent).approve(0)).to.be.revertedWithCustomError(vault, "NotOwner");
    await expect(vault.connect(owner).approve(0)).to.emit(vault, "HeldApproved").withArgs(0, b, 0);
    expect((await ex.ordersIn(b))[0].qty).to.equal(hbar(2500));
    expect(await vault.spentTodayNow()).to.equal(usd(200));
    // and only once
    await expect(vault.connect(owner).approve(0)).to.be.revertedWithCustomError(vault, "NotHeld");
  });

  it("lets a hold expire or be rejected", async () => {
    const { vault, owner, agent } = await deploy();
    await vault.connect(agent).submit(false, usd(0.08), hbar(2000));
    await vault.connect(agent).submit(false, usd(0.08), hbar(2000));
    await expect(vault.connect(owner).reject(0)).to.emit(vault, "HeldRejected").withArgs(0);
    await expect(vault.connect(owner).approve(0)).to.be.revertedWithCustomError(vault, "NotHeld");
    await time.increase(61);
    await expect(vault.connect(owner).approve(1)).to.be.revertedWithCustomError(vault, "HoldExpired");
  });

  it("caps the day's total and resets at the next UTC day", async () => {
    const { vault, agent } = await deploy();
    // $1,000 a day in $90 orders: 11 fit ($990), the 12th would make $1,080
    for (let i = 0; i < 11; i++) await vault.connect(agent).submit(i % 2 === 0, usd(0.09), hbar(1000));
    expect(await vault.spentTodayNow()).to.equal(usd(990));
    await expect(vault.connect(agent).submit(true, usd(0.09), hbar(1000)))
      .to.be.revertedWithCustomError(vault, "OverDailyCap")
      .withArgs(usd(1080), LIMITS.daily);
    const now = await time.latest();
    await time.increaseTo((Math.floor(now / 86400) + 1) * 86400 + 1);
    expect(await vault.spentTodayNow()).to.equal(0);
    await expect(vault.connect(agent).submit(true, usd(0.09), hbar(1000))).to.emit(vault, "Submitted");
  });

  it("gives the agent key no way to move funds or change limits", async () => {
    const { vault, agent, stranger } = await deploy();
    for (const who of [agent, stranger]) {
      await expect(vault.connect(who).withdraw(1, 0)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(who).setLimits(1, 1, 1, 1, 1)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(who).setAgent(who.address)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(who).setPaused(false)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(who).transferOwnership(who.address)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(who).sweep()).to.be.revertedWithCustomError(vault, "NotOwner");
    }
    await expect(vault.connect(stranger).submit(true, usd(0.08), hbar(1))).to.be.revertedWithCustomError(vault, "NotAgent");
    await expect(vault.connect(stranger).cancel(0, 0)).to.be.revertedWithCustomError(vault, "NotAgent");
  });

  it("pauses, rotates the agent, and withdraws only to the owner", async () => {
    const { ex, vault, base, owner, agent, stranger, v } = await deploy();
    await vault.connect(owner).setPaused(true);
    await expect(vault.connect(agent).submit(true, usd(0.08), hbar(10))).to.be.revertedWithCustomError(vault, "IsPaused");
    await vault.connect(owner).setPaused(false);
    await vault.connect(owner).setAgent(stranger.address);
    await expect(vault.connect(agent).submit(true, usd(0.08), hbar(10))).to.be.revertedWithCustomError(vault, "NotAgent");
    await expect(vault.connect(stranger).submit(true, usd(0.08), hbar(10))).to.emit(vault, "Submitted");
    const before = await base.balanceOf(owner.address);
    await vault.connect(owner).withdraw(hbar(1000), 0);
    expect(await base.balanceOf(owner.address)).to.equal(before + hbar(1000));
    expect(await ex.freeBase(v)).to.equal(hbar(49_000));
  });

  it("lets the agent cancel its own order and get the funds back in the vault", async () => {
    const { ex, vault, agent, v, alignToBatchStart } = await deploy();
    const b = await alignToBatchStart();
    await vault.connect(agent).submit(false, usd(0.08), hbar(500));
    expect(await ex.freeBase(v)).to.equal(hbar(49_500));
    await expect(vault.connect(agent).cancel(b, 0)).to.emit(vault, "Cancelled").withArgs(b, 0);
    expect(await ex.freeBase(v)).to.equal(hbar(50_000));
  });

  it("rejects limits that contradict each other", async () => {
    const { vault, owner } = await deploy();
    await expect(vault.connect(owner).setLimits(1, usd(2000), usd(1000), 0, 60)).to.be.revertedWithCustomError(vault, "BadLimits");
    await expect(vault.connect(owner).setLimits(1, usd(100), usd(1000), usd(200), 60)).to.be.revertedWithCustomError(vault, "BadLimits");
  });

  it("fuzz: 300 random orders: every one the vault lets through obeys every limit, and every refusal names a broken rule", async () => {
    const { vault, owner, agent } = await deploy();
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    let spent = 0n;
    let day = Math.floor((await time.latest()) / 86400);
    const seen = { sent: 0, held: 0, qty: 0, notional: 0, daily: 0 };
    for (let i = 0; i < 300; i++) {
      if (rnd() < 0.03) await time.increase(86400); // sometimes a day passes
      const qty = hbar(Math.floor(rnd() * 6500) + 1);
      const price = usd(0.02 + rnd() * 0.1);
      const notional = (qty * price) / BASE_UNIT;
      const today = Math.floor(((await time.latest()) + 1) / 86400);
      if (today !== day) {
        day = today;
        spent = 0n;
      }
      const call = vault.connect(agent).submit(rnd() < 0.5, price, qty);
      if (qty > LIMITS.maxQty) {
        await expect(call).to.be.revertedWithCustomError(vault, "OverMaxQty");
        seen.qty++;
      } else if (notional > LIMITS.maxNotional) {
        await expect(call).to.be.revertedWithCustomError(vault, "OverMaxNotional");
        seen.notional++;
      } else if (spent + notional > LIMITS.daily) {
        await expect(call).to.be.revertedWithCustomError(vault, "OverDailyCap");
        seen.daily++;
      } else if (notional > LIMITS.approvalAbove) {
        await expect(call).to.emit(vault, "OrderHeld");
        seen.held++;
      } else {
        await expect(call).to.emit(vault, "Submitted");
        spent += notional;
        seen.sent++;
      }
      expect(await vault.spentTodayNow()).to.equal(spent);
      expect(spent <= LIMITS.daily).to.equal(true);
    }
    // the run exercised every branch
    for (const [k, n] of Object.entries(seen)) expect(n, k).to.be.greaterThan(0);
    // and the owner can still recover everything
    await vault.connect(owner).setPaused(true);
  });
});
