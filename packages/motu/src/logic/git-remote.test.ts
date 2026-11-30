import { expect, test } from "bun:test";
import { gitSshCommand, parseShortstat } from "./git-remote";

test("SSH is non-interactive and uses the configured identity and known hosts", () => {
  expect(
    gitSshCommand({
      sshKeyFile: "/private/deploy-key",
      knownHostsFile: "/private/known_hosts",
    }),
  ).toBe(
    "ssh -F /dev/null -i /private/deploy-key -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/private/known_hosts",
  );
});

test("shortstat parses singular, plural, omitted counts and empty diffs", () => {
  expect(
    parseShortstat(" 1 file changed, 1 insertion(+), 1 deletion(-)\n"),
  ).toEqual({ files: 1, insertions: 1, deletions: 1 });
  expect(parseShortstat(" 2 files changed, 5 insertions(+)\n")).toEqual({
    files: 2,
    insertions: 5,
    deletions: 0,
  });
  expect(parseShortstat(" 3 files changed, 4 deletions(-)\n")).toEqual({
    files: 3,
    insertions: 0,
    deletions: 4,
  });
  expect(parseShortstat(" 1 file changed\n")).toEqual({
    files: 1,
    insertions: 0,
    deletions: 0,
  });
  expect(parseShortstat("")).toEqual({ files: 0, insertions: 0, deletions: 0 });
  expect(parseShortstat("1 files changed, nonsense")).toBeUndefined();
  expect(parseShortstat("9007199254740993 files changed")).toBeUndefined();
});
