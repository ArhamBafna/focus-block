const domainElement = document.getElementById("blocked-domain");
const goBackButton = document.getElementById("go-back");

/**
 * The redirect now carries the blocklist entry the user blocked — a plain domain,
 * or the text of a wildcard — and never the address that was blocked. Any value
 * that still parses as a URL (a rule installed by an older version) is reduced to
 * its host so a path or search term can never be displayed.
 */
function labelFrom(value) {
  let text = value;
  try {
    text = new URL(value).hostname;
  } catch {
    // Not a URL: the value already is the entry the user chose to block.
  }
  return text.trim().replace(/^www\./, "");
}

try {
  const rawLabel = new URLSearchParams(window.location.search).get("url");
  let label = rawLabel ? labelFrom(rawLabel) : "";

  if (!label && document.referrer) {
    try {
      label = new URL(document.referrer).hostname.replace(/^www\./, "");
    } catch {
      // Keep the fallback text when the browser exposes no usable referrer.
    }
  }

  if (label && domainElement) {
    domainElement.textContent = label;
  }
} catch {
  // Keep fallback text when the page has no usable label at all.
}

goBackButton?.addEventListener("click", () => {
  history.back();
});
