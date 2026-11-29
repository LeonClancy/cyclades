export function isSessionValid(expiresAt: number, now: number): boolean {
  return expiresAt > now;
}

export function parseCookie(
  header: string | null,
  name: string,
): string | undefined {
  let value: string | undefined;
  for (const pair of header?.split(";") ?? []) {
    const separator = pair.indexOf("=");
    if (separator < 0 || pair.slice(0, separator).trim() !== name) continue;
    if (value !== undefined) return undefined;
    value = pair.slice(separator + 1).trim();
  }
  return value;
}

export function isSafeWriteOrigin(
  origin: string | null,
  host: string | null,
  secFetchSite: string | null,
): boolean {
  if (
    secFetchSite !== null &&
    secFetchSite !== "same-origin" &&
    secFetchSite !== "none"
  )
    return false;
  return (
    host !== null &&
    (origin === null ||
      origin === `http://${host}` ||
      origin === `https://${host}`)
  );
}

const htmlEntities: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (character) => htmlEntities[character] ?? character,
  );
}
