import { expect, test } from "bun:test";
import { mergeFailure } from "./merge";

test("only an exact work tip descended from the base may be pushed", () => {
  const commit = "a".repeat(40);
  expect(mergeFailure("b".repeat(40), commit, undefined)).toBe(
    "commitMismatch",
  );
  expect(mergeFailure(commit, commit, 1)).toBe("notFastForward");
  expect(mergeFailure(commit, commit, 128)).toBe("pushFailed");
  expect(mergeFailure(commit, commit, 0)).toBeUndefined();
});
