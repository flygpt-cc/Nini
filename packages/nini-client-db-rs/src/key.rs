//! The SQLCipher database key (T648).
//!
//! ## What the key is
//!
//! A SQLCipher `PRAGMA key` is either a passphrase (put through the KDF) or a
//! **raw key** written as a hex literal: `PRAGMA key = "x'<64 hex chars>'"`. This
//! crate uses the raw form — 32 random bytes, no password, no KDF — because the
//! user never types it; there is nothing to recover from memory, so a passphrase
//! would only add a KDF that nobody benefits from.
//!
//! A raw key must therefore be *generated*, not derived: [`random_hex_key`] is
//! the only producer, and [`validate_hex_key`] is the only accepted shape.
//!
//! ## Where it lives
//!
//! macOS Keychain, as a generic password item:
//!
//! | field   | value                       |
//! | ------- | --------------------------- |
//! | service | `cc.flygpt.nini.client-data` |
//! | account | `db-key`                    |
//!
//! [`load_or_create_key`] is get-or-create: the first launch writes a fresh key,
//! every later launch reads the same one, and **deleting the keychain item makes
//! the existing database unreadable** (that is what encryption means here).
//!
//! ## Every other platform
//!
//! There is no keychain implementation yet, and the one thing this crate will
//! **not** do is fall back to plaintext: a non-macOS build returns
//! [`crate::Error::KeyUnavailable`] and the desktop store stays closed (the UI
//! keeps its network read path). TODO(T648+): Windows Credential Manager
//! (`windows` crate, `CRED_TYPE_GENERIC`) and Linux Secret Service
//! (`secret-service` crate) — a deliberate separate slice, not a silent `bundled`.

use crate::{Error, Result};

/// Keychain service name (`security find-generic-password -s …`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // used only by the macOS binding
pub const KEYCHAIN_SERVICE: &str = "cc.flygpt.nini.client-data";

/// Keychain account name inside [`KEYCHAIN_SERVICE`].
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // used only by the macOS binding
pub const KEYCHAIN_ACCOUNT: &str = "db-key";

/// Raw key length in bytes. SQLCipher's raw-key form is 32 bytes (256 bits).
pub const KEY_BYTES: usize = 32;

/// Hex characters in a raw key (`2 * KEY_BYTES`).
pub const KEY_HEX_LEN: usize = KEY_BYTES * 2;

/// `errSecItemNotFound`, the only keychain miss that means "create one".
#[cfg(target_os = "macos")]
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25_300;

/// A fresh 32-byte key, hex-encoded (lowercase, [`KEY_HEX_LEN`] chars).
///
/// OS entropy via `getrandom` — never a PRNG seeded from time, and never reused
/// across files. Returns [`Error::KeyUnavailable`] when the OS entropy source
/// itself fails, because there is no safe fallback for a key.
pub fn random_hex_key() -> Result<String> {
    let mut bytes = [0u8; KEY_BYTES];
    getrandom::getrandom(&mut bytes)
        .map_err(|error| Error::KeyUnavailable(format!("OS entropy unavailable: {error}")))?;
    Ok(hex_encode(&bytes))
}

/// Reject anything that is not exactly [`KEY_HEX_LEN`] hex characters.
///
/// Done before the value reaches SQL: the key is interpolated into a `PRAGMA`
/// (which cannot be parameterised), so a shape check is the only thing standing
/// between a typo and a SQL string built from user input. Returns the key
/// borrowed, so callers can keep it without a second allocation.
pub fn validate_hex_key(key: &str) -> Result<&str> {
    if key.len() != KEY_HEX_LEN {
        return Err(Error::InvalidKey(format!(
            "expected {KEY_HEX_LEN} hex characters ({} bytes), got {}",
            KEY_BYTES,
            key.len()
        )));
    }
    if !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(Error::InvalidKey(
            "key is not hexadecimal (only 0-9 a-f are accepted)".to_string(),
        ));
    }
    Ok(key)
}

/// Lowercase hex, no allocator surprise: two chars per byte into one `String`.
fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Read the key from the macOS Keychain, creating and storing one on first use.
#[cfg(target_os = "macos")]
pub fn load_or_create_key() -> Result<String> {
    use security_framework::passwords::{generic_password, set_generic_password, PasswordOptions};

    // `PasswordOptions` is `!Send` (it holds CF types) and is used immediately —
    // the whole call is synchronous, which is fine on a Tauri worker thread.
    let options = PasswordOptions::new_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
    match generic_password(options) {
        Ok(bytes) => {
            let text = String::from_utf8(bytes).map_err(|_| {
                Error::KeyUnavailable(format!(
                    "keychain item {KEYCHAIN_SERVICE}/{KEYCHAIN_ACCOUNT} is not UTF-8"
                ))
            })?;
            let key = text.trim().to_string();
            // A stored item that is not a 32-byte hex key is corrupt, not "maybe
            // it works": refusing is the only answer that cannot lose data.
            validate_hex_key(&key)?;
            Ok(key)
        }
        Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => {
            let key = random_hex_key()?;
            set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, key.as_bytes()).map_err(
                |error| {
                    Error::KeyUnavailable(format!(
                        "cannot store the database key in the keychain \
                         ({KEYCHAIN_SERVICE}/{KEYCHAIN_ACCOUNT}): {error}"
                    ))
                },
            )?;
            Ok(key)
        }
        Err(error) => Err(Error::KeyUnavailable(format!(
            "cannot read the database key from the keychain \
             ({KEYCHAIN_SERVICE}/{KEYCHAIN_ACCOUNT}): {error}"
        ))),
    }
}

/// Non-macOS: there is no keychain binding yet, and plaintext is **not** a
/// fallback. See the module docs.
#[cfg(not(target_os = "macos"))]
pub fn load_or_create_key() -> Result<String> {
    Err(Error::KeyUnavailable(format!(
        "no keychain implementation for this platform ({}); the client-data store \
         refuses to open rather than fall back to plaintext \
         (TODO: Windows Credential Manager / Linux Secret Service)",
        std::env::consts::OS
    )))
}

#[cfg(test)]
mod tests {
    use super::{hex_encode, random_hex_key, validate_hex_key, KEY_HEX_LEN};

    #[test]
    fn generated_keys_are_32_bytes_of_hex_and_never_repeat() {
        let first = random_hex_key().unwrap();
        let second = random_hex_key().unwrap();
        assert_eq!(first.len(), KEY_HEX_LEN);
        assert!(first.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(first, second, "two keys must not collide");
    }

    #[test]
    fn hex_encoding_is_lowercase_and_padded() {
        assert_eq!(hex_encode(&[0x00, 0x0f, 0xa0, 0xff]), "000fa0ff");
    }

    #[test]
    fn malformed_keys_are_refused() {
        // Short, long, non-hex and empty are all `InvalidKey`, before any SQL.
        for bad in ["", "ab", &"ab".repeat(31), &"zz".repeat(32)] {
            assert!(
                matches!(validate_hex_key(bad), Err(crate::Error::InvalidKey(_))),
                "{bad:?} should not validate"
            );
        }
        // A `PRAGMA` injection through the key field is impossible: quotes and
        // semicolons are not hex digits and fail the same length/shape check.
        assert!(validate_hex_key("'); DROP TABLE meta; --").is_err());
        assert!(validate_hex_key(&"AB".repeat(32)).is_ok());
    }
}
