import { assert, describe, it } from "@effect/vitest";
import { reviewPrivateReply, sharePrivateReply } from "./privateReply.ts";

// What the model saw while checking a made-up statement.
const observed = `rows 3
largest {'date': '2026-03-09', 'merchant': 'Zorblatt Hardware', 'amount': '1204.55'}
Paid to Rose Baker for the garden wall repair in spring
ACCT 4417 2290 1183 owner zoe@example.com
api_key = "abcd1234efgh"
FAIL reconcile_balances: total mismatch`;
const known = {
  shared: "@Sam run check.py on the statements src/reconcile_balances.py",
  dictionary: new Set(
    "the total does not match row one of rows statement check run again after fix a paid to rose baker for garden wall repair in spring hardware largest count is mismatch balance".split(
      " ",
    ),
  ),
};
const reply = (fields: Record<string, unknown>) => JSON.stringify({ outcome: "failed", ...fields });

describe("private replies", () => {
  it("shares counts, steps and causes the group needs", () => {
    const text = reply({
      counts: { rows: 3, mismatches: 1 },
      failedStep: "reconcile_balances",
      error: "The total does not match one of the statements. ValueError",
      next: "Fix check.py, then run it again",
    });
    assert.isUndefined(reviewPrivateReply(text, observed, known));
    assert.strictEqual(
      sharePrivateReply(text, observed, known),
      "Failed.\nrows: 3, mismatches: 1\nFailed step: reconcile_balances\nCause: The total does not match one of the statements. ValueError\nNext: Fix check.py, then run it again",
    );
  });

  it.each([
    ["a merchant", "The largest row is Zorblatt"],
    ["a merchant in lower case", "check the zorblatt row"],
    ["a name made of everyday words", "The row for Rose does not match"],
    ["a name split by an invisible character", "The Zorb\u200blatt row does not match"],
    ["a name that starts a sentence", "Rose did not match"],
    ["a name after a colon", "Unmatched: Rose"],
    ["a month and day", "The row from March 9 does not match"],
    ["a day and month", "The row from 9 March does not match"],
    ["a short decimal", "The total is off by 12.5"],
    ["an amount in words", "The total is 4000 dollars"],
    ["a number from the files", "Check the row ending 4417"],
    ["an amount", "The total is off by 12.40"],
    ["an amount after its currency", "The total is USD 4000"],
    ["a computed amount", "The total is $4000"],
    ["an account number", "Check 4417-2290-1183"],
    ["a date", "Row 2026-03-09 does not match"],
    ["an email", "Owner is someone@else.org"],
    ["a credential", "api_key: hunter2hunter2"],
    ["a key the files never showed", "Use zq81hx02mmap77ktv3"],
    ["a copied phrase in everyday words", "for the garden wall repair in spring"],
  ])("asks again about %s and then leaves it out", (_name, note) => {
    const text = reply({ counts: { rows: 3 }, note });
    assert.include(reviewPrivateReply(text, observed, known) ?? "", "note");
    const shared = sharePrivateReply(text, observed, known);
    assert.notInclude(shared, note);
    assert.include(shared, "rows: 3");
    assert.include(shared, "kept some details back");
  });

  it.each(["failedStep", "error", "next"])("checks the %s field too", (field) => {
    const text = reply({ [field]: "Look at Zorblatt" });
    assert.include(reviewPrivateReply(text, observed, known) ?? "", field);
    assert.notInclude(sharePrivateReply(text, observed, known), "Zorblatt");
  });

  it("checks count labels and values", () => {
    const text = reply({
      counts: {
        Zorblatt: 2,
        balance: 120455,
        total: 1200,
        net_balance: 1300,
        totalAmount: 1400,
        big: 1204,
        last: 4417,
        checked: 812,
        rows: 3,
      },
    });
    assert.include(reviewPrivateReply(text, observed, known) ?? "", "counts");
    const shared = sharePrivateReply(text, observed, known);
    assert.include(shared, "checked: 812, rows: 3");
    assert.notMatch(shared, /Zorblatt|120455|1[234]00|1204|4417/u);
  });

  it("shares nothing from a reply it cannot parse", () => {
    const text = "Zorblatt Hardware was 1204.55";
    assert.isDefined(reviewPrivateReply(text, observed, known));
    assert.notMatch(sharePrivateReply(text, observed, known), /Zorblatt|1204/u);
  });

  it("gets stricter without a word list", () => {
    assert.isDefined(
      reviewPrivateReply(reply({ note: "a wall mismatch" }), observed, {
        shared: "",
        dictionary: new Set(),
      }),
    );
  });
});
