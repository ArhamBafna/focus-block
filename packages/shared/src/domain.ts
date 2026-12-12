/** Characters allowed inside a stored domain or wildcard match text. */
export const SAFE_DOMAIN_CHARS = /^[a-z0-9.-]+$/;

export function isValidStoredDomain(domain: unknown): boolean {
  if (typeof domain !== "string") return false;
  const str = domain.toLowerCase();

  if (str.startsWith("*")) {
    const matchText = str.slice(1);
    return matchText.length >= 4 && SAFE_DOMAIN_CHARS.test(matchText);
  }

  return str.includes(".") && SAFE_DOMAIN_CHARS.test(str);
}

export function normalizeDomain(input: string): string | null {
  let str = input.trim().toLowerCase();
  if (!str) return null;

  if (str.startsWith("*")) {
    const matchText = str.slice(1).trim();
    if (!isValidStoredDomain(`*${matchText}`)) {
      return null;
    }
    return `*${matchText}`;
  }

  if (str.startsWith("http://")) {
    str = str.slice(7);
  } else if (str.startsWith("https://")) {
    str = str.slice(8);
  }

  const slashIndex = str.indexOf("/");
  if (slashIndex !== -1) {
    str = str.slice(0, slashIndex);
  }

  const queryIndex = str.indexOf("?");
  if (queryIndex !== -1) {
    str = str.slice(0, queryIndex);
  }

  const hashIndex = str.indexOf("#");
  if (hashIndex !== -1) {
    str = str.slice(0, hashIndex);
  }

  const colonIndex = str.indexOf(":");
  if (colonIndex !== -1) {
    str = str.slice(0, colonIndex);
  }

  if (str.startsWith("www.")) {
    str = str.slice(4);
  }

  if (!isValidStoredDomain(str)) {
    return null;
  }

  return str;
}
