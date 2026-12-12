use std::path::PathBuf;

/// Dedicated permanent development extension ID derived from the committed public key in manifest.json.
pub const DEV_EXTENSION_ID: &str = "gmlbmoeejgjgmeffemfelecnmbiglfld";

const WEB_STORE_EXTENSION_ID_FILENAME: &str = "focusblock-web-store-extension-id.txt";
const NATIVE_MANIFEST_FILENAME: &str = "com.focusblock.bridge.json";
const EMPTY_ORIGIN: &str = "chrome-extension:///";

/// Normalizes an extension ID or origin to a canonical `chrome-extension://<id>/`.
pub fn normalize_origin(raw: &str) -> String {
    let trimmed = raw.trim();
    let without_prefix = trimmed
        .strip_prefix("chrome-extension://")
        .unwrap_or(trimmed);
    let id = without_prefix.trim_matches('/');
    format!("chrome-extension://{}/", id.to_ascii_lowercase())
}

/// Returns `true` when `id` is a valid 32-character Chrome extension ID (`a`..=`p`).
pub fn is_valid_extension_id(id: &str) -> bool {
    id.len() == 32 && id.chars().all(|c| c.is_ascii_lowercase() && c <= 'p')
}

/// Returns the canonical dev extension origin (`chrome-extension://<DEV_EXTENSION_ID>/`).
pub fn dev_extension_origin() -> String {
    normalize_origin(DEV_EXTENSION_ID)
}

/// Reads the optional `FOCUSBLOCK_EXTENSION_ID` environment override as a canonical origin.
pub fn env_extension_origin() -> Option<String> {
    let id = std::env::var("FOCUSBLOCK_EXTENSION_ID").ok()?;
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return None;
    }
    let norm = normalize_origin(trimmed);
    if norm == EMPTY_ORIGIN {
        None
    } else {
        Some(norm)
    }
}

/// Collects candidate directories that may contain FocusBlock manifest or web-store ID files.
pub fn candidate_extension_dirs(include_cwd: bool) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(parent) = exe_path.parent() {
            dirs.push(parent.to_path_buf());
        }
    }
    if include_cwd {
        if let Ok(cwd) = std::env::current_dir() {
            dirs.push(cwd);
        }
    }
    for var in ["ProgramData", "LOCALAPPDATA", "APPDATA"] {
        if let Ok(val) = std::env::var(var) {
            dirs.push(PathBuf::from(val));
        }
    }
    dirs
}

fn push_unique_origin(origins: &mut Vec<String>, raw: &str) {
    let norm = normalize_origin(raw);
    if norm != EMPTY_ORIGIN && !origins.contains(&norm) {
        origins.push(norm);
    }
}

/// Error returned when a non-empty web store extension ID file does not contain
/// a valid 32-character Chrome extension ID.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("invalid Chrome extension ID")]
pub struct InvalidExtensionIdError;

/// Parses the contents of a `focusblock-web-store-extension-id.txt` file into a canonical origin.
/// Returns `Ok(Some(origin))` when valid, `Ok(None)` when blank, or `Err(InvalidExtensionIdError)` when non-empty and invalid.
pub fn parse_web_store_extension_id(
    text: &str,
) -> Result<Option<String>, InvalidExtensionIdError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if is_valid_extension_id(trimmed) {
        Ok(Some(normalize_origin(trimmed)))
    } else {
        Err(InvalidExtensionIdError)
    }
}

/// Extracts, normalizes, and deduplicates `allowed_origins` entries from a native messaging manifest JSON string.
pub fn parse_manifest_allowed_origins(text: &str) -> Result<Vec<String>, serde_json::Error> {
    let value: serde_json::Value = serde_json::from_str(text)?;
    let mut origins = Vec::new();
    if let Some(arr) = value.get("allowed_origins").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                push_unique_origin(&mut origins, s);
            }
        }
    }
    Ok(origins)
}

/// Discovers the configured release (Chrome Web Store) extension origin from
/// `FOCUSBLOCK_EXTENSION_ID` or `focusblock-web-store-extension-id.txt` in candidate directories.
pub fn configured_release_extension_origin() -> Option<String> {
    configured_release_extension_origin_in(env_extension_origin(), &candidate_extension_dirs(true))
}

/// Pure/testable implementation of [`configured_release_extension_origin`] using caller-provided
/// environment override and candidate directories.
pub fn configured_release_extension_origin_in(
    env_origin: Option<String>,
    dirs: &[PathBuf],
) -> Option<String> {
    if let Some(norm) = env_origin {
        let normalized = normalize_origin(&norm);
        if normalized != EMPTY_ORIGIN {
            return Some(normalized);
        }
    }

    for dir in dirs {
        for candidate in [
            dir.join("FocusBlock").join(WEB_STORE_EXTENSION_ID_FILENAME),
            dir.join(WEB_STORE_EXTENSION_ID_FILENAME),
        ] {
            if let Ok(text) = std::fs::read_to_string(candidate) {
                if let Ok(Some(origin)) = parse_web_store_extension_id(&text) {
                    return Some(origin);
                }
            }
        }
    }
    None
}

/// Result of discovering allowed Chrome extension origins across environment,
/// installed native messaging manifests, and web store ID files.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExtensionOriginDiscovery {
    pub origins: Vec<String>,
    pub warnings: Vec<String>,
}

/// Discovers all allowed extension origins from the permanent dev ID,
/// `FOCUSBLOCK_EXTENSION_ID`, installed `com.focusblock.bridge.json` manifests,
/// and `focusblock-web-store-extension-id.txt` files.
pub fn discover_extension_origins() -> ExtensionOriginDiscovery {
    discover_extension_origins_in(env_extension_origin(), &candidate_extension_dirs(false))
}

/// Pure/testable implementation of [`discover_extension_origins`] using caller-provided
/// environment override and candidate directories.
pub fn discover_extension_origins_in(
    env_origin: Option<String>,
    dirs: &[PathBuf],
) -> ExtensionOriginDiscovery {
    let mut origins = vec![dev_extension_origin()];
    let mut warnings = Vec::new();

    if let Some(origin) = env_origin {
        push_unique_origin(&mut origins, &origin);
    }

    for dir in dirs {
        let manifest_paths = [
            dir.join("FocusBlock").join(NATIVE_MANIFEST_FILENAME),
            dir.join(NATIVE_MANIFEST_FILENAME),
        ];
        let mut found_manifest = false;
        for manifest in manifest_paths {
            let text = match std::fs::read_to_string(&manifest) {
                Ok(t) => t,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => {
                    warnings.push(format!(
                        "failed to read manifest {}: {e}",
                        manifest.display()
                    ));
                    continue;
                }
            };

            let manifest_origins = match parse_manifest_allowed_origins(&text) {
                Ok(o) => o,
                Err(e) => {
                    warnings.push(format!(
                        "failed to parse manifest {}: {e}",
                        manifest.display()
                    ));
                    continue;
                }
            };

            if found_manifest {
                warnings.push(format!(
                    "warning: multiple manifests found in directory, merging origins: {}",
                    manifest.display()
                ));
            }
            found_manifest = true;

            for origin in manifest_origins {
                push_unique_origin(&mut origins, &origin);
            }
        }

        let release_id_paths = [
            dir.join("FocusBlock").join(WEB_STORE_EXTENSION_ID_FILENAME),
            dir.join(WEB_STORE_EXTENSION_ID_FILENAME),
        ];
        for release_path in release_id_paths {
            if let Ok(text) = std::fs::read_to_string(&release_path) {
                match parse_web_store_extension_id(&text) {
                    Ok(Some(origin)) => push_unique_origin(&mut origins, &origin),
                    Ok(None) => {}
                    Err(InvalidExtensionIdError) => warnings.push(format!(
                        "invalid release extension id in {}",
                        release_path.display()
                    )),
                }
            }
        }
    }

    ExtensionOriginDiscovery { origins, warnings }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "focus-core-origin-test-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn normalizes_origins_and_validates_ids() {
        assert_eq!(
            normalize_origin(" ABCDEF/ "),
            "chrome-extension://abcdef/"
        );
        assert_eq!(
            normalize_origin("chrome-extension://GMLBMOEEJGJGMEFFEMFELECNMBIGLFLD/"),
            format!("chrome-extension://{DEV_EXTENSION_ID}/")
        );
        assert_eq!(normalize_origin(" /// "), "chrome-extension:///");

        assert!(is_valid_extension_id(DEV_EXTENSION_ID));
        assert!(is_valid_extension_id("abcdefghijklmnopabcdefghijklmnop"));
        assert!(!is_valid_extension_id("abcdefghijklmnopabcdefghijklmno")); // 31 chars
        assert!(!is_valid_extension_id("abcdefghijklmnopabcdefghijklmnoq")); // 'q' > 'p'
        assert!(!is_valid_extension_id("ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP")); // uppercase
    }

    #[test]
    fn parses_web_store_id_and_manifest_origins() {
        let valid_id = "abcdefghijklmnopabcdefghijklmnop";
        assert_eq!(
            parse_web_store_extension_id(&format!("  {valid_id}\n")),
            Ok(Some(format!("chrome-extension://{valid_id}/")))
        );
        assert_eq!(parse_web_store_extension_id("   \n"), Ok(None));
        assert_eq!(
            parse_web_store_extension_id("not-valid"),
            Err(InvalidExtensionIdError)
        );

        let manifest = r#"{
            "name": "com.focusblock.bridge",
            "allowed_origins": [
                "chrome-extension://abcdefghijklmnopabcdefghijklmnop/",
                "ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP",
                "/",
                123
            ]
        }"#;
        assert_eq!(
            parse_manifest_allowed_origins(manifest).expect("manifest parses"),
            vec!["chrome-extension://abcdefghijklmnopabcdefghijklmnop/".to_string()]
        );
    }

    #[test]
    fn release_origin_prefers_env_then_web_store_id_file() {
        let temp = TempDir::new();
        let subdir = temp.0.join("FocusBlock");
        std::fs::create_dir_all(&subdir).expect("create FocusBlock subdir");
        let file_id = "ponmlkjihgfedcbaponmlkjihgfedcba";
        std::fs::write(subdir.join(WEB_STORE_EXTENSION_ID_FILENAME), format!("{file_id}\n"))
            .expect("write id file");

        let env_id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        assert_eq!(
            configured_release_extension_origin_in(
                Some(normalize_origin(env_id)),
                std::slice::from_ref(&temp.0)
            ),
            Some(format!("chrome-extension://{env_id}/"))
        );

        assert_eq!(
            configured_release_extension_origin_in(None, std::slice::from_ref(&temp.0)),
            Some(format!("chrome-extension://{file_id}/"))
        );
    }

    #[test]
    fn discover_origins_merges_manifests_and_web_store_ids_and_reports_warnings() {
        let temp = TempDir::new();
        let subdir = temp.0.join("FocusBlock");
        std::fs::create_dir_all(&subdir).expect("create FocusBlock subdir");

        let manifest_id_1 = "cccccccccccccccccccccccccccccccc";
        let manifest_id_2 = "dddddddddddddddddddddddddddddddd";
        let webstore_id = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

        std::fs::write(
            subdir.join(NATIVE_MANIFEST_FILENAME),
            format!(
                r#"{{"allowed_origins":["chrome-extension://{manifest_id_1}/","chrome-extension://{DEV_EXTENSION_ID}/"]}}"#
            ),
        )
        .expect("write subdir manifest");
        std::fs::write(
            temp.0.join(NATIVE_MANIFEST_FILENAME),
            format!(r#"{{"allowed_origins":["chrome-extension://{manifest_id_2}/"]}}"#),
        )
        .expect("write root manifest");
        std::fs::write(subdir.join(WEB_STORE_EXTENSION_ID_FILENAME), webstore_id)
            .expect("write valid webstore id");
        std::fs::write(temp.0.join(WEB_STORE_EXTENSION_ID_FILENAME), "bad-id")
            .expect("write invalid webstore id");

        let discovery = discover_extension_origins_in(
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into()),
            std::slice::from_ref(&temp.0),
        );

        assert_eq!(
            discovery.origins,
            vec![
                format!("chrome-extension://{DEV_EXTENSION_ID}/"),
                "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/".to_string(),
                format!("chrome-extension://{manifest_id_1}/"),
                format!("chrome-extension://{manifest_id_2}/"),
                format!("chrome-extension://{webstore_id}/"),
            ]
        );
        assert_eq!(discovery.warnings.len(), 2);
        assert!(discovery.warnings[0].contains("multiple manifests found"));
        assert!(discovery.warnings[1].contains("invalid release extension id"));
    }
}
