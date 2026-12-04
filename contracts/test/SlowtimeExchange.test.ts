import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { clearBatch, type BookOrder } from "../../packages/clearing/src/index";

const BASE_UNIT = 10n ** 8n; // sHBAR, 8 decimals
const USD = 10n ** 6n; // sUSD, 6 decimals
const px = (x: number) => (BigInt(Math.round(x * 100)) * USD) / 100n;
const q = (x: number) => BigInt(Math.round(x * 1e4)) * (BASE_UNIT / 10_000n);

async function deploy(batchSeconds = 10, feeBps = 0, clockFee = 0n) {
  const signers = await ethers.getSigners();
  const Token = await ethers.getContractFactory("MockToken");
  const base = await Token.deploy("Slowtime HBAR", "sHBAR", 8);
  const quote = await Token.deploy("Slowtime USD", "sUSD", 6);
  const Ex = await ethers.getContractFactory("SlowtimeExchangeHarness");
  const ex = await Ex.deploy(await base.getAddress(), await quote.getAddress(), BASE_UNIT, batchSeconds, feeBps, clockFee);
  const fund = async (who: (typeof signers)[number], b: bigint, qu: bigint) => {
    await base.mint(who.address, b);
    await quote.mint(who.address, qu);
    await base.connect(who).approve(await ex.getAddress(), b);
    await quote.connect(who).approve(await ex.getAddress(), qu);
    await ex.connect(who).deposit(b, qu);
  };
  const alignToBatchStart = async () => {
    const g = await ex.GENESIS();
    const bs = await ex.BATCH_SECONDS();
    const now = BigInt(await time.latest());
    await time.increaseTo(g + ((now - g) / bs + 1n) * bs);
    return ex.currentBatch();
  };
  const closeAndTick = async (batchId: bigint) => {
    await time.increaseTo(await ex.batchEnd(batchId));
    return ex.tick();
  };
  const solvent = async (traders: string[]) => {
    let fb = 0n;
    let fq = 0n;
    for (const t of traders) {
      fb += await ex.freeBase(t);
      fq += await ex.freeQuote(t);
    }
    expect(await base.balanceOf(await ex.getAddress())).to.equal(fb, "base accounted");
    expect(await quote.balanceOf(await ex.getAddress())).to.equal(fq + (await ex.feesQuote()), "quote accounted");
  };
  return { ex, base, quote, signers, fund, alignToBatchStart, closeAndTick, solvent };
}

describe("SlowtimeExchange", () => {
  it("clears a simple cross at one price and settles balances", async () => {
    const { ex, signers, fund, alignToBatchStart, closeAndTick, solvent } = await deploy();
    const [, alice, bob] = signers;
    await fund(alice, 0n, px(1000));
    await fund(bob, q(10), 0n);
    const b = await alignToBatchStart();
    await ex.connect(alice).placeOrder(true, px(101), q(5));
    await ex.connect(bob).placeOrder(false, px(99), q(5));
    await expect(closeAndTick(b)).to.emit(ex, "BatchCleared").withArgs(b, px(100), q(5), 2);
    expect(await ex.freeBase(alice.address)).to.equal(q(5));
    expect(await ex.freeQuote(alice.address)).to.equal(px(1000) - px(500));
    expect(await ex.freeQuote(bob.address)).to.equal(px(500));
    expect(await ex.freeBase(bob.address)).to.equal(q(5));
    await solvent([alice.address, bob.address]);
  });

  it("refunds everything when nothing crosses", async () => {
    const { ex, signers, fund, alignToBatchStart, closeAndTick, solvent } = await deploy();
    const [, alice, bob] = signers;
    await fund(alice, 0n, px(1000));
    await fund(bob, q(10), 0n);
    const b = await alignToBatchStart();
    await ex.connect(alice).placeOrder(true, px(98), q(5));
    await ex.connect(bob).placeOrder(false, px(99), q(5));
    await expect(closeAndTick(b)).to.emit(ex, "BatchCleared").withArgs(b, 0, 0, 2);
    expect(await ex.freeQuote(alice.address)).to.equal(px(1000));
    expect(await ex.freeBase(bob.address)).to.equal(q(10));
    await solvent([alice.address, bob.address]);
  });

  it("treats every order in a batch as simultaneous: a cancel beats the sniper", async () => {
    const { ex, signers, fund, alignToBatchStart, closeAndTick, solvent } = await deploy();
    const [, maker, sniper] = signers;
    await fund(maker, q(1000), px(1_000_000));
    await fund(sniper, 0n, px(1_000_000));
    const b = await alignToBatchStart();
    // maker quotes around fair value 100
    await ex.connect(maker).placeOrder(true, px(99.5), q(100)); // index 0
    await ex.connect(maker).placeOrder(false, px(100.5), q(100)); // index 1
    // news: fair value jumps to 103. Sniper fires first...
    await ex.connect(sniper).placeOrder(true, px(101), q(100));
    // ...the maker, an LLM, re-quotes seconds later but still inside the batch
    await ex.connect(maker).cancelOrder(b, 0);
    await ex.connect(maker).cancelOrder(b, 1);
    await ex.connect(maker).placeOrder(true, px(102.5), q(100));
    await ex.connect(maker).placeOrder(false, px(103.5), q(100));
    await expect(closeAndTick(b)).to.emit(ex, "BatchCleared").withArgs(b, 0, 0, 5);
    expect(await ex.freeBase(sniper.address)).to.equal(0n);
    expect(await ex.freeBase(maker.address)).to.equal(q(1000));
    await solvent([maker.address, sniper.address]);
  });

  it("matches the TypeScript reference engine on 30 random books", async () => {
    const { ex, signers, fund, alignToBatchStart, closeAndTick, solvent } = await deploy(1000);
    const traders = signers.slice(1, 6);
    for (const t of traders) await fund(t, q(100_000), px(100_000_000));
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let k = 0; k < 30; k++) {
      const b = await alignToBatchStart();
      const book: BookOrder[] = [];
      const n = 1 + rnd(14);
      for (let i = 0; i < n; i++) {
        const isBuy = rnd(2) === 0;
        const price = px(95 + rnd(11) + rnd(4) * 0.25);
        const qty = q(1 + rnd(40)) + BigInt(rnd(1000));
        const t = traders[rnd(traders.length)];
        await ex.connect(t).placeOrder(isBuy, price, qty);
        book.push({ isBuy, price, qty });
      }
      if (rnd(3) === 0 && n > 1) {
        // cancel one order placed by its owner
        const orders = await ex.ordersIn(b);
        const idx = rnd(n);
        const owner = traders.find((t) => t.address === orders[idx].trader)!;
        await ex.connect(owner).cancelOrder(b, idx);
        book[idx].cancelled = true;
      }
      const expected = clearBatch(book);
      const rcpt = await (await closeAndTick(b)).wait();
      const res = await ex.results(b);
      expect(res.price).to.equal(expected.price, `price, book ${k}`);
      expect(res.volume).to.equal(expected.volume, `volume, book ${k}`);
      const fills = book.map(() => 0n);
      for (const log of rcpt!.logs) {
        const parsed = ex.interface.parseLog(log);
        if (parsed?.name === "Fill" && parsed.args.batchId === b) fills[Number(parsed.args.index)] += parsed.args.filled;
      }
      expect(fills).to.deep.equal(expected.fills, `fills, book ${k}`);
    }
    await solvent(traders.map((t) => t.address));
  });

  it("charges fees, keeps rounding dust, and stays solvent", async () => {
    const { ex, signers, fund, alignToBatchStart, closeAndTick, solvent } = await deploy(100, 5);
    const traders = signers.slice(1, 5);
    for (const t of traders) await fund(t, q(1000), px(1_000_000));
    const b = await alignToBatchStart();
    await ex.connect(traders[0]).placeOrder(true, px(100.33), q(3.3333));
    await ex.connect(traders[1]).placeOrder(true, px(100.01), q(7.7777));
    await ex.connect(traders[2]).placeOrder(false, px(99.97), q(5.5555));
    await ex.connect(traders[3]).placeOrder(false, px(100.0), q(4.4444));
    await closeAndTick(b);
    expect(await ex.feesQuote()).to.be.gt(0n);
    await solvent(traders.map((t) => t.address));
  });

  describe("Belltower clock", () => {
    it("books one tick at the batch end on the first order, not on every order", async () => {
      const { ex, signers, fund, alignToBatchStart } = await deploy();
      const [, alice] = signers;
      await fund(alice, q(10), px(10_000));
      const b = await alignToBatchStart();
      await expect(ex.connect(alice).placeOrder(true, px(90), q(1)))
        .to.emit(ex, "TickScheduled")
        .withArgs((await ex.batchEnd(b)) + 3n, ethers.getAddress("0x0000000000000000000000000000000000005c4e"));
      await ex.connect(alice).placeOrder(true, px(91), q(1));
      expect(await ex.scheduledCount()).to.equal(1n);
      expect(await ex.scheduledFor()).to.equal((await ex.batchEnd(b)) + 3n);
      expect(await ex.needsBell()).to.equal(false);
    });

    it("tick clears due batches and books the next pending one", async () => {
      const { ex, signers, fund, alignToBatchStart, closeAndTick } = await deploy();
      const [, alice, bob] = signers;
      await fund(alice, 0n, px(10_000));
      await fund(bob, q(10), 0n);
      const b = await alignToBatchStart();
      await ex.connect(alice).placeOrder(true, px(100), q(1));
      // jump into the next batch and place there: the clock must ring for both
      await time.increaseTo(await ex.batchEnd(b));
      await ex.connect(bob).placeOrder(false, px(100), q(1)); // also clears batch b on entry
      expect((await ex.results(b)).cleared).to.equal(true);
      expect(await ex.pendingCount()).to.equal(1n);
      await closeAndTick(b + 1n);
      expect((await ex.results(b + 1n)).cleared).to.equal(true);
      expect(await ex.pendingCount()).to.equal(0n);
    });

    it("keeps trading if scheduling fails, and anyone can ring the bell", async () => {
      const { ex, signers, fund, alignToBatchStart } = await deploy();
      const [, alice, bob, stranger] = signers;
      await ex.setScheduleWorks(false);
      await fund(alice, 0n, px(10_000));
      await fund(bob, q(10), 0n);
      const b = await alignToBatchStart();
      await expect(ex.connect(alice).placeOrder(true, px(100), q(1))).to.emit(ex, "TickScheduleFailed");
      await ex.connect(bob).placeOrder(false, px(100), q(1));
      await time.increaseTo(await ex.batchEnd(b));
      await expect(ex.connect(stranger).tick()).to.emit(ex, "BatchCleared").withArgs(b, px(100), q(1), 2);
    });

    it("an early tick (timestamp before the batch end) re-books instead of stalling", async () => {
      const { ex, signers, fund, alignToBatchStart } = await deploy();
      const [, alice, bob] = signers;
      await fund(alice, 0n, px(10_000));
      await fund(bob, q(10), 0n);
      const b = await alignToBatchStart();
      await ex.connect(alice).placeOrder(true, px(100), q(1));
      await ex.connect(bob).placeOrder(false, px(100), q(1));
      // the network fires the bell, but block.timestamp reads 2 s before the batch end
      await time.increaseTo((await ex.batchEnd(b)) - 2n);
      const before = await ex.scheduledCount();
      await ex.tick();
      expect((await ex.results(b)).cleared).to.equal(false);
      expect(await ex.scheduledCount()).to.equal(before + 1n); // booked again
      await time.increaseTo((await ex.batchEnd(b)) + 3n);
      await expect(ex.tick()).to.emit(ex, "BatchCleared").withArgs(b, px(100), q(1), 2);
    });

    it("requires the clock fee", async () => {
      const { ex, signers, fund } = await deploy(10, 0, 1000n);
      const [, alice] = signers;
      await fund(alice, 0n, px(10_000));
      await expect(ex.connect(alice).placeOrder(true, px(100), q(1))).to.be.revertedWithCustomError(ex, "ClockFeeTooLow");
      await ex.connect(alice).placeOrder(true, px(100), q(1), { value: 1000n });
    });
  });

  describe("guards", () => {
    it("rejects cancels after the batch closes and cancels by others", async () => {
      const { ex, signers, fund, alignToBatchStart } = await deploy();
      const [, alice, bob] = signers;
      await fund(alice, 0n, px(10_000));
      const b = await alignToBatchStart();
      await ex.connect(alice).placeOrder(true, px(100), q(1));
      await expect(ex.connect(bob).cancelOrder(b, 0)).to.be.revertedWithCustomError(ex, "NotYourOrder");
      await time.increaseTo(await ex.batchEnd(b));
      await expect(ex.connect(alice).cancelOrder(b, 0)).to.be.revertedWithCustomError(ex, "BatchClosed");
    });

    it("rejects orders the trader cannot pay for", async () => {
      const { ex, signers, fund } = await deploy();
      const [, alice] = signers;
      await fund(alice, q(1), px(50));
      await expect(ex.connect(alice).placeOrder(true, px(100), q(1))).to.be.revertedWithCustomError(ex, "InsufficientBalance");
      await expect(ex.connect(alice).placeOrder(false, px(100), q(2))).to.be.revertedWithCustomError(ex, "InsufficientBalance");
    });

    it("caps a batch at 32 orders", async () => {
      const { ex, signers, fund, alignToBatchStart } = await deploy(1000);
      const [, alice] = signers;
      await fund(alice, 0n, px(1_000_000));
      await alignToBatchStart();
      for (let i = 0; i < 32; i++) await ex.connect(alice).placeOrder(true, px(90 + (i % 5)), q(1));
      await expect(ex.connect(alice).placeOrder(true, px(90), q(1))).to.be.revertedWithCustomError(ex, "BatchFull");
    });

    it("a full 32-order batch clears inside a 3.5M-gas scheduled tick", async () => {
      const { ex, signers, fund, alignToBatchStart, closeAndTick } = await deploy(1000);
      const traders = signers.slice(1, 9);
      for (const t of traders) await fund(t, q(10_000), px(10_000_000));
      const b = await alignToBatchStart();
      for (let i = 0; i < 32; i++) {
        const t = traders[i % traders.length];
        await ex.connect(t).placeOrder(i % 2 === 0, px(98 + (i % 7) * 0.5), q(1 + (i % 9)));
      }
      const rcpt = await (await closeAndTick(b)).wait();
      console.log(`      gas to clear 32 orders: ${rcpt!.gasUsed}`);
      // the real tick also spends ~1.41M gas booking the next bell on Hedera
      expect(rcpt!.gasUsed + 1_450_000n).to.be.lt(3_500_000n);
    });
  });
});
