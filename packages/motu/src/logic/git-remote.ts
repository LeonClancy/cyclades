import { DiffStatSchema } from "@cyclades/contract";

export function gitSshCommand({
  sshKeyFile,
  knownHostsFile,
}: {
  sshKeyFile: string;
  knownHostsFile: string;
}): string {
  return [
    "ssh -F /dev/null",
    `-i ${sshKeyFile}`,
    "-o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes",
    `-o UserKnownHostsFile=${knownHostsFile}`,
  ].join(" ");
}

export function parseShortstat(output: string) {
  const text = output.trim();
  if (text === "") return { files: 0, insertions: 0, deletions: 0 };
  const match =
    /^(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?$/.exec(
      text,
    );
  if (match === null) return undefined;
  return DiffStatSchema.safeParse({
    files: Number(match[1]),
    insertions: Number(match[2] ?? 0),
    deletions: Number(match[3] ?? 0),
  }).data;
}
