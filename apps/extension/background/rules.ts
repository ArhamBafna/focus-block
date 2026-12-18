import { isValidStoredDomain } from "@shared";
import { type ActiveSessionRecord } from "../shared/storage-types";

// Rule IDs start at 1. We use IDs 1..N for blocked domains.
// We reserve no IDs for anything else.
const BASE_RULE_ID = 1;
const BLOCKED_PAGE_PATH = "blocked/index.html";

/** Escape every regex metacharacter so a stored entry can never corrupt a regexFilter. */
export function addDomainRules(
  rules: chrome.declarativeNetRequest.Rule[],
  domain: string,
  priority: number,
  action: chrome.declarativeNetRequest.RuleAction,
  nextId: number
): number {
  if (!isValidStoredDomain(domain)) {
    if (domain) {
      console.warn(`[FocusBlocker] Skipping invalid stored entry: ${JSON.stringify(domain)}`);
    }
    return nextId;
  }

  const resourceTypes = [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME];
  // The block notice receives the entry the user blocked, never the address that
  // was blocked. Substituting the whole matched URL (\0) put the path and the
  // search terms into a browser-visible extension URL, so a blocked search was
  // written into the URL bar and kept in browser history (FB-SEC-036).
  const noticeLabel = domain.startsWith("*") ? domain.slice(1) : domain;

  const makeRuleAction = (): chrome.declarativeNetRequest.RuleAction => {
    if (
      action.type === chrome.declarativeNetRequest.RuleActionType.REDIRECT &&
      action.redirect?.url
    ) {
      return {
        type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
        redirect: {
          url: `${action.redirect.url}?url=${noticeLabel}`,
        },
      };
    }
    return action;
  };

  if (domain.startsWith("*")) {
    const matchText = domain.slice(1);
    rules.push({
      id: nextId++,
      priority,
      action: makeRuleAction(),
      condition: { urlFilter: `*${matchText}*`, resourceTypes },
    });
    return nextId;
  }

  // Keep exact-domain behavior unchanged: main domain plus explicit www.
  for (const urlFilter of [`||${domain}^`, `||www.${domain}^`]) {
    rules.push({
      id: nextId++,
      priority,
      action: makeRuleAction(),
      condition: { urlFilter, resourceTypes },
    });
  }
  return nextId;
}

/** Build blocklist rules. Allowlist entries use higher priority than blocks. */
export function buildRules(
  blocklist: string[],
  whitelist: string[],
  temporaryAllows: string[],
  extensionId: string
): chrome.declarativeNetRequest.Rule[] {
  const blockedPageUrl = `chrome-extension://${extensionId}/${BLOCKED_PAGE_PATH}`;
  const rules: chrome.declarativeNetRequest.Rule[] = [];
  let id = BASE_RULE_ID;

  for (const domain of whitelist) {
    id = addDomainRules(
      rules,
      domain,
      2,
      { type: chrome.declarativeNetRequest.RuleActionType.ALLOW },
      id
    );
  }
  for (const domain of temporaryAllows) {
    id = addDomainRules(
      rules,
      domain,
      3,
      { type: chrome.declarativeNetRequest.RuleActionType.ALLOW },
      id
    );
  }
  for (const domain of blocklist) {
    id = addDomainRules(
      rules,
      domain,
      1,
      {
        type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
        redirect: { url: blockedPageUrl },
      },
      id
    );
  }

  return rules;
}

/**
 * Given a whitelist, generate rules for lockdown mode.
 * Blocks EVERYTHING (priority 1) except whitelisted domains and extension pages (priority 2).
 */
export function buildLockdownRules(
  whitelist: string[],
  temporaryAllows: string[],
  extensionId: string
): chrome.declarativeNetRequest.Rule[] {
  const blockedPageUrl = `chrome-extension://${extensionId}/${BLOCKED_PAGE_PATH}`;
  const rules: chrome.declarativeNetRequest.Rule[] = [];
  let id = BASE_RULE_ID;

  // 1. Allow rules for whitelisted domains (priority 2)
  for (const domain of whitelist) {
    id = addDomainRules(
      rules,
      domain,
      2,
      { type: chrome.declarativeNetRequest.RuleActionType.ALLOW },
      id
    );
  }

  // Temporary exceptions always win, including when permanent rules conflict.
  for (const domain of temporaryAllows) {
    id = addDomainRules(
      rules,
      domain,
      3,
      { type: chrome.declarativeNetRequest.RuleActionType.ALLOW },
      id
    );
  }

  // 2. Allow rule for extension pages so the popup and blocked page still work (priority 2)
  rules.push({
    id: id++,
    priority: 2,
    action: { type: chrome.declarativeNetRequest.RuleActionType.ALLOW },
    condition: {
      urlFilter: `chrome-extension://${extensionId}/*`,
      resourceTypes: [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME],
    },
  });

  // 3. Catch-all redirect rule (priority 1)
  rules.push({
    id: id++,
    priority: 1,
    action: {
      type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
      redirect: { url: blockedPageUrl },
    },
    condition: {
      resourceTypes: [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME],
    },
  });

  return rules;
}

/**
 * Remove all existing dynamic rules and optionally install new ones.
 * Skips the DNR round-trip when the rule set is byte-identical to the last
 * applied one, so reconcile passes never churn the rules engine.
 */
let lastRulesJson: string | null = null;

export async function updateBlockingRules(
  newRules: chrome.declarativeNetRequest.Rule[]
): Promise<void> {
  const json = JSON.stringify(newRules);
  if (json === lastRulesJson) return;

  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const existingIds = existing.map((r) => r.id);

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existingIds,
    addRules: newRules,
  });
  lastRulesJson = json;

  console.log(
    `[FocusBlocker] Rules updated: removed ${existingIds.length}, added ${newRules.length}`
  );
}

/**
 * Install rules and verify Chrome accepted the full batch.
 * Used before committing any active_session record to storage.
 */
export async function installAndVerifyRules(
  rules: chrome.declarativeNetRequest.Rule[]
): Promise<void> {
  await updateBlockingRules(rules);
  const installed = await chrome.declarativeNetRequest.getDynamicRules();
  if (installed.length < rules.length) {
    throw new Error(
      `Chrome accepted ${installed.length} of ${rules.length} blocking rules`
    );
  }
}

export function buildRulesForSession(
  mode: ActiveSessionRecord["mode"],
  blocklist: string[],
  whitelist: string[],
  allowDomains: string[]
): chrome.declarativeNetRequest.Rule[] {
  const extensionId = chrome.runtime.id;
  return mode === "lockdown"
    ? buildLockdownRules(whitelist, allowDomains, extensionId)
    : buildRules(blocklist, whitelist, allowDomains, extensionId);
}

/**
 * Clear all blocking rules (session ended).
 */
export async function clearAllRules(): Promise<void> {
  await updateBlockingRules([]);
}
