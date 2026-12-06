// Mutation test: plant one bug at a time in the contracts and check the test suite catches it.
//
//   node scripts/mutation.mjs             (from contracts/; about 10 s per mutant)
//   (kept out of test/: hardhat would load it as a test file and recurse)
//
// Each mutant is a single text replacement that should break a rule the tests promise. A mutant that
// survives (all tests still pass) means a rule is untested. The original files are always restored.
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const VAULT = "contracts/ThinkerVault.sol";
const EX = "contracts/SlowtimeExchange.sol";

const mutants = [
  // ThinkerVault: who may do what
  [VAULT, "submit / onlyAgent removed", "        payable\n        onlyAgent\n", "        payable\n"],
  [VAULT, "withdraw open to anyone", "function withdraw(uint256 baseAmount, uint256 quoteAmount) external onlyOwner", "function withdraw(uint256 baseAmount, uint256 quoteAmount) external"],
  [VAULT, "approve open to anyone", "function approve(uint256 id) external payable onlyOwner", "function approve(uint256 id) external payable"],
  [VAULT, "setLimits open to anyone", "        external\n        onlyOwner\n    {\n        _setLimits", "        external\n    {\n        _setLimits"],
  // ThinkerVault: the limits
  [VAULT, "per-order qty check off by one", "if (qty > maxQty)", "if (qty > maxQty + 1)"],
  [VAULT, "notional check removed", "if (notional > maxNotional) revert OverMaxNotional(notional, maxNotional);", ""],
  [VAULT, "daily cap uses > instead of the sum", "uint256 wouldBe = spentTodayNow() + notional;", "uint256 wouldBe = notional;"],
  [VAULT, "daily tally never grows", "spentToday += notional;", "spentToday += 0;"],
  [VAULT, "daily tally never resets", "        if (today != day) {\n            day = today;\n            spentToday = 0;\n        }", "        day = today;"],
  [VAULT, "approval line ignored", "outcome = notional > approvalAbove ? 1 : 0;", "outcome = 0;"],
  [VAULT, "holds never expire", "if (block.timestamp > h.expires) revert HoldExpired(id);", ""],
  [VAULT, "approved hold can be approved again", "        h.state = 2;\n", ""],
  [VAULT, "pause ignored", "if (paused) revert IsPaused();", ""],
  [VAULT, "limits sanity check removed", "if (maxNotional_ > dailyNotional_ || approvalAbove_ > maxNotional_) revert BadLimits();", ""],
  // SlowtimeExchange: the auction
  [EX, "cancel by anyone", "if (o.trader != msg.sender) revert NotYourOrder();", ""],
  [EX, "cancel after the batch closed", "if (batchId != currentBatch()) revert BatchClosed();", ""],
  [EX, "buy locks no fee", "lock = notional + _ceilDiv(notional * feeBps, BPS);", "lock = notional;"],
  [EX, "sell locks nothing", "            lock = qty;\n", "            lock = 0;\n"],
  [EX, "withdraw more than free", "if (baseAmount > freeBase[msg.sender] || quoteAmount > freeQuote[msg.sender]) revert InsufficientBalance();", ""],
  [EX, "clock fee not enforced", "if (msg.value < clockFee) revert ClockFeeTooLow();", ""],
  [EX, "batch cap off by one", "if (book.length >= MAX_ORDERS_PER_BATCH) revert BatchFull();", "if (book.length > MAX_ORDERS_PER_BATCH) revert BatchFull();"],
];

function test() {
  try {
    execSync("npx hardhat test", { cwd: root, stdio: "pipe", env: { ...process.env, SOLC_LOCAL: process.env.SOLC_LOCAL ?? "" } });
    return true; // all passed: the mutant survived
  } catch {
    return false; // something failed: caught
  }
}

const originals = new Map();
for (const [file] of mutants) if (!originals.has(file)) originals.set(file, fs.readFileSync(path.join(root, file), "utf8"));
const restore = () => {
  for (const [file, text] of originals) fs.writeFileSync(path.join(root, file), text);
};
process.on("SIGINT", () => {
  restore();
  process.exit(130);
});

if (!test()) {
  console.error("the unmutated suite fails: fix that first");
  process.exit(1);
}
let caught = 0;
const survivors = [];
try {
  for (const [file, name, from, to] of mutants) {
    const orig = originals.get(file);
    if (orig.split(from).length !== 2) throw new Error(`mutant "${name}": pattern not found exactly once in ${file}`);
    fs.writeFileSync(path.join(root, file), orig.replace(from, to));
    const survived = test();
    fs.writeFileSync(path.join(root, file), orig);
    console.log(`${survived ? "SURVIVED" : "caught  "}  ${path.basename(file)}: ${name}`);
    if (survived) survivors.push(name);
    else caught++;
  }
} finally {
  restore();
}
console.log(`\n${caught}/${mutants.length} mutants caught${survivors.length ? `; survived: ${survivors.join(", ")}` : ""}`);
process.exit(survivors.length ? 1 : 0);
