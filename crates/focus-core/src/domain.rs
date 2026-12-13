/// Normalize a domain for storage and matching.
pub fn normalize_domain(input: &str) -> Option<String> {
    let mut domain = input.trim().to_lowercase();
    if domain.is_empty() {
        return None;
    }
    if let Some(stripped) = domain.strip_prefix("http://") {
        domain = stripped.to_string();
    } else if let Some(stripped) = domain.strip_prefix("https://") {
        domain = stripped.to_string();
    }
    if let Some((host, _)) = domain.split_once('/') {
        domain = host.to_string();
    }
    if let Some((host, _)) = domain.split_once('?') {
        domain = host.to_string();
    }
    if let Some((host, _)) = domain.split_once('#') {
        domain = host.to_string();
    }
    if let Some((host, _)) = domain.split_once(':') {
        domain = host.to_string();
    }
    domain = domain.trim_end_matches('.').to_string();
    if let Some(stripped) = domain.strip_prefix("www.") {
        if stripped.contains('.') {
            domain = stripped.to_string();
        }
    }
    if domain.is_empty()
        || !domain.contains('.')
        || !domain
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-'))
    {
        return None;
    }
    Some(domain)
}

/// Normalize a domain or leading-`*` wildcard for blocklist, allowlist,
/// and temporary-allow inputs.
/// Matches the extension's `normalizeDomainInput` contract.
pub fn normalize_domain_or_wildcard(input: &str) -> Option<String> {
    let trimmed = input.trim().to_ascii_lowercase();
    if let Some(rest) = trimmed.strip_prefix('*') {
        let match_text = rest.trim();
        if match_text.len() < 4
            || !match_text
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-'))
        {
            return None;
        }
        return Some(format!("*{match_text}"));
    }
    normalize_domain(input)
}

/// Returns true if `host` matches `rule` (exact or subdomain suffix).
pub fn domain_matches(host: &str, rule: &str) -> bool {
    let host = normalize_domain(host).unwrap_or_else(|| host.to_lowercase());
    let rule = normalize_domain(rule).unwrap_or_else(|| rule.to_lowercase());
    host == rule || host.ends_with(&format!(".{rule}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_urls() {
        assert_eq!(
            normalize_domain("https://www.YouTube.com/watch?v=1"),
            Some("youtube.com".into())
        );
        assert_eq!(
            normalize_domain("telepathy.com/"),
            Some("telepathy.com".into())
        );
        assert_eq!(
            normalize_domain("telepathy.com?query=1"),
            Some("telepathy.com".into())
        );
        assert_eq!(
            normalize_domain("telepathy.com#hash"),
            Some("telepathy.com".into())
        );
        assert_eq!(
            normalize_domain("http://telepathy.com:8080/path"),
            Some("telepathy.com".into())
        );
        assert_eq!(
            normalize_domain("www.telepathy.com"),
            Some("telepathy.com".into())
        );
        assert_eq!(
            normalize_domain("https://youtube.com./"),
            Some("youtube.com".into())
        );
        assert_eq!(normalize_domain("www.com"), Some("www.com".into()));
    }

    #[test]
    fn rejects_invalid_input() {
        assert_eq!(normalize_domain(""), None);
        assert_eq!(normalize_domain("   "), None);
        assert_eq!(normalize_domain("no-dot"), None);
        assert_eq!(normalize_domain("has space.com"), None);
    }

    #[test]
    fn matches_subdomains() {
        assert!(domain_matches("m.youtube.com", "youtube.com"));
        assert!(domain_matches("www.reddit.com", "reddit.com"));
        assert!(!domain_matches("notyoutube.com", "youtube.com"));
    }

    #[test]
    fn normalizes_wildcards_and_domains_for_temporary_allows() {
        assert_eq!(
            normalize_domain_or_wildcard("  *Game "),
            Some("*game".into())
        );
        assert_eq!(
            normalize_domain_or_wildcard("*google.com"),
            Some("*google.com".into())
        );
        assert_eq!(
            normalize_domain_or_wildcard("https://www.YouTube.com/watch?v=1"),
            Some("youtube.com".into())
        );
        assert_eq!(normalize_domain_or_wildcard("*"), None);
        assert_eq!(normalize_domain_or_wildcard("*e"), None);
        assert_eq!(normalize_domain_or_wildcard("*abc"), None);
        assert_eq!(normalize_domain_or_wildcard("*bad space"), None);
        assert_eq!(normalize_domain_or_wildcard("a!b.com"), None);
        assert_eq!(normalize_domain("a!b.com"), None);
    }
}
