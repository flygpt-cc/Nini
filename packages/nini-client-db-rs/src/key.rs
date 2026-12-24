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
//! One logical item, `service = cc.flygpt.nini.client-data`, `account = db-key`,
//! stored in the OS keystore of every supported desktop platform:
//!
//! | platform | store | exact mapping |
//! | -------- | ----- | ------------- |
//! | macOS | Keychain generic password | `service` = `cc.flygpt.nini.client-data`, `account` = `db-key` |
//! | Windows | Credential Manager generic credential (`CRED_TYPE_GENERIC`) | `TargetName` = `cc.flygpt.nini.client-data`, `UserName` = `db-key`, `Persist` = `CRED_PERSIST_LOCAL_MACHINE` |
//! | Linux | Secret Service (`org.freedesktop.secrets`) item in the default collection | attributes `service` = `cc.flygpt.nini.client-data`, `account` = `db-key`; label `nini client-data db-key`; content type `text/plain` |
//!
//! [`load_or_create_key`] is get-or-create: the first launch writes a fresh key,
//! every later launch reads the same one, and **deleting the stored item makes
//! the existing database unreadable** (that is what encryption means here).
//! A stored value is always UTF-8 decoded, trimmed and checked with
//! [`validate_hex_key`] before it reaches SQL.
//!
//! ## Unsupported platforms
//!
//! The one thing this crate will **not** do is fall back to plaintext: a target
//! with no keystore binding returns [`crate::Error::KeyUnavailable`] and the
//! desktop store stays closed (the UI keeps its network read path). The same
//! error is returned when the keystore itself is missing or refuses access
//! (Windows API error, locked Secret Service collection, no D-Bus session, a
//! Secret Service prompt nobody answers).

use crate::{Error, Result};

/// Keystore service name: macOS Keychain service, Windows credential
/// `TargetName`, Linux Secret Service attribute `service`.
#[cfg_attr(
    not(any(target_os = "macos", target_os = "windows", target_os = "linux")),
    allow(dead_code)
)]
pub const KEYCHAIN_SERVICE: &str = "cc.flygpt.nini.client-data";

/// Keystore account name inside [`KEYCHAIN_SERVICE`]: macOS Keychain account,
/// Windows credential `UserName`, Linux Secret Service attribute `account`.
#[cfg_attr(
    not(any(target_os = "macos", target_os = "windows", target_os = "linux")),
    allow(dead_code)
)]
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
        Ok(bytes) => decode_stored_key(
            &bytes,
            &format!("keychain item {KEYCHAIN_SERVICE}/{KEYCHAIN_ACCOUNT}"),
        ),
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

/// Turn a stored secret back into a validated key: UTF-8 → trim →
/// [`validate_hex_key`].
///
/// `location` names the store in the error ("keychain item …", "Windows
/// Credential Manager item …", "Secret Service item …") so a corrupt value can
/// be found. Shared by all backends: the validation rule must not drift
/// between them.
#[cfg_attr(
    not(any(target_os = "macos", target_os = "windows", target_os = "linux")),
    allow(dead_code)
)]
fn decode_stored_key(bytes: &[u8], location: &str) -> Result<String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| Error::KeyUnavailable(format!("{location} is not UTF-8")))?;
    let key = text.trim().to_string();
    // A stored item that is not a 32-byte hex key is corrupt, not "maybe it
    // works": refusing is the only answer that cannot lose data.
    validate_hex_key(&key)?;
    Ok(key)
}

/// Run `work` on a helper thread and wait at most `timeout` for its result.
///
/// Returns `Err(reason)` on timeout, if the worker panicked, or if the OS
/// refused to spawn it. The timeout exists for Linux (see
/// [`linux_load_or_create_key`]): the `secret-service` crate has no timeout
/// option, and a prompt nobody answers must not block desktop startup forever.
/// On timeout the worker is left detached — the D-Bus call cannot be cancelled,
/// but startup gets its error and the process can still exit.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn with_timeout<T, F>(timeout: std::time::Duration, work: F) -> std::result::Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("nini-keychain".to_string())
        .spawn(move || {
            let _ = sender.send(work());
        })
        .map_err(|error| format!("cannot start the keystore worker thread: {error}"))?;
    match receiver.recv_timeout(timeout) {
        Ok(result) => Ok(result),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            Err(format!("timed out after {} s", timeout.as_secs()))
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            Err("the keystore worker thread stopped without a result".to_string())
        }
    }
}

/// Windows: Windows Credential Manager generic credential.
///
/// `TargetName` = [`KEYCHAIN_SERVICE`] and `UserName` = [`KEYCHAIN_ACCOUNT`]
/// (the same service/account pair macOS uses). See the module docs table.
#[cfg(target_os = "windows")]
pub fn load_or_create_key() -> Result<String> {
    windows_credential::load_or_create_key()
}

#[cfg(target_os = "windows")]
mod windows_credential {
    //! `CredReadW` / `CredWriteW` / `CredFree` bindings (Win32 C API).
    #![allow(unsafe_code)]

    use super::{decode_stored_key, random_hex_key, KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE};
    use crate::{Error, Result};
    use std::ptr;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{
        CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    /// The secret is stored as a 64-character UTF-8 string (no NUL terminator
    /// is required for `CredentialBlob`; `CredentialBlobSize` carries the length).
    const LOCATION: &str = "Windows Credential Manager generic credential \
                            (TargetName=cc.flygpt.nini.client-data, UserName=db-key)";

    fn wide_nul(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Read the credential blob. `Ok(None)` means the credential does not exist.
    fn read_secret() -> Result<Option<Vec<u8>>> {
        let mut target = wide_nul(KEYCHAIN_SERVICE);
        let mut credential: *mut CREDENTIALW = ptr::null_mut();
        // SAFETY: `target` is a NUL-terminated UTF-16 string that outlives the
        // call; `credential` is a valid out-pointer for the returned allocation.
        let ok = unsafe { CredReadW(target.as_mut_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) };
        if ok == 0 {
            // SAFETY: no arguments; reads the calling thread's last error.
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(Error::KeyUnavailable(format!(
                "cannot read the database key from {LOCATION}: Win32 error {code}"
            )));
        }
        if credential.is_null() {
            // Success supposedly guarantees a blob; never dereference null.
            return Err(Error::KeyUnavailable(format!(
                "cannot read the database key from {LOCATION}: CredReadW returned no credential"
            )));
        }
        // SAFETY: `CredReadW` succeeded, so `credential` points to a valid
        // `CREDENTIALW` owned by Credential Manager until `CredFree`.
        let blob = unsafe {
            let credential = &*credential;
            if credential.CredentialBlobSize == 0 || credential.CredentialBlob.is_null() {
                Vec::new()
            } else {
                std::slice::from_raw_parts(
                    credential.CredentialBlob,
                    credential.CredentialBlobSize as usize,
                )
                .to_vec()
            }
        };
        // SAFETY: the pointer came from `CredReadW` and is freed exactly once.
        unsafe { CredFree(credential.cast()) };
        Ok(Some(blob))
    }

    /// Store the credential blob, overwriting any existing generic credential
    /// with the same `TargetName`.
    fn write_secret(secret: &[u8]) -> Result<()> {
        let mut target = wide_nul(KEYCHAIN_SERVICE);
        let mut username = wide_nul(KEYCHAIN_ACCOUNT);
        let mut blob = secret.to_vec();
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            UserName: username.as_mut_ptr(),
            ..Default::default()
        };
        // SAFETY: all pointers inside `credential` point to live buffers that
        // outlive the call; `CredWriteW` copies the data before returning.
        let ok = unsafe { CredWriteW(&credential, 0) };
        if ok == 0 {
            // SAFETY: no arguments; reads the calling thread's last error.
            let code = unsafe { GetLastError() };
            return Err(Error::KeyUnavailable(format!(
                "cannot store the database key in {LOCATION}: Win32 error {code}"
            )));
        }
        Ok(())
    }

    pub(super) fn load_or_create_key() -> Result<String> {
        match read_secret()? {
            Some(bytes) => decode_stored_key(&bytes, LOCATION),
            None => {
                let key = random_hex_key()?;
                write_secret(key.as_bytes())?;
                Ok(key)
            }
        }
    }
}

/// Linux: freedesktop Secret Service (`org.freedesktop.secrets`), default
/// collection, item attributes `service=cc.flygpt.nini.client-data` and
/// `account=db-key`. See the module docs table.
#[cfg(target_os = "linux")]
pub fn load_or_create_key() -> Result<String> {
    const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
    match with_timeout(TIMEOUT, linux_load_or_create_key) {
        Ok(result) => result,
        Err(reason) => Err(Error::KeyUnavailable(format!(
            "cannot get the database key from the Secret Service \
             (service=cc.flygpt.nini.client-data, account=db-key): {reason}; \
             is a Secret Service provider (gnome-keyring / KWallet) running on the \
             session D-Bus and unlocked?"
        ))),
    }
}

/// The blocking Secret Service round-trip, run on the helper thread of
/// [`with_timeout`].
///
/// `EncryptionType::Dh` negotiates the encrypted session (`crypto-rust`):
/// the key never crosses the D-Bus socket in clear text.
#[cfg(target_os = "linux")]
fn linux_load_or_create_key() -> Result<String> {
    use secret_service::blocking::SecretService;
    use secret_service::EncryptionType;
    use std::collections::HashMap;

    const LOCATION: &str =
        "Secret Service item (service=cc.flygpt.nini.client-data, account=db-key)";
    const LABEL: &str = "nini client-data db-key";
    const CONTENT_TYPE: &str = "text/plain";

    fn unavailable(action: &str, error: &dyn std::fmt::Display) -> Error {
        Error::KeyUnavailable(format!(
            "cannot {action} the database key via the Secret Service ({LOCATION}): {error}; \
             is a Secret Service provider (gnome-keyring / KWallet) running on the \
             session D-Bus and unlocked?"
        ))
    }

    fn attributes() -> HashMap<&'static str, &'static str> {
        HashMap::from([
            ("service", KEYCHAIN_SERVICE),
            ("account", KEYCHAIN_ACCOUNT),
        ])
    }

    /// `Ok(Some(secret))` when an unlocked item exists, `Ok(None)` when the
    /// attributes match nothing, `Err` when the item is locked or the call fails.
    fn read_existing(service: &SecretService<'_>) -> Result<Option<Vec<u8>>> {
        let found = service
            .search_items(attributes())
            .map_err(|error| unavailable("search", &error))?;
        if let Some(item) = found.unlocked.first() {
            return item
                .get_secret()
                .map(Some)
                .map_err(|error| unavailable("read", &error));
        }
        if !found.locked.is_empty() {
            return Err(Error::KeyUnavailable(format!(
                "the database key in the Secret Service ({LOCATION}) is locked; \
                 unlock the login collection and retry"
            )));
        }
        Ok(None)
    }

    let service = SecretService::connect(EncryptionType::Dh)
        .map_err(|error| unavailable("connect to", &error))?;

    if let Some(bytes) = read_existing(&service)? {
        return decode_stored_key(&bytes, LOCATION);
    }

    // Missing: create in the default collection, look it up again, and only
    // trust what the service returns on the second read.
    let key = random_hex_key()?;
    let collection = service
        .get_default_collection()
        .map_err(|error| unavailable("get the default collection for", &error))?;
    if collection
        .is_locked()
        .map_err(|error| unavailable("check the lock state of", &error))?
    {
        return Err(Error::KeyUnavailable(format!(
            "the default Secret Service collection holding {LOCATION} is locked; \
             unlock the login collection and retry"
        )));
    }
    let created = collection.create_item(
        LABEL,
        attributes(),
        key.as_bytes(),
        false, // replace: never overwrite an existing key
        CONTENT_TYPE,
    );
    if let Err(error) = created {
        // A concurrent launch may have created the same item between our search
        // and this call (`replace = false`); the re-read decides, not a guess.
        if let Some(bytes) = read_existing(&service)? {
            return decode_stored_key(&bytes, LOCATION);
        }
        return Err(unavailable("store", &error));
    }
    match read_existing(&service)? {
        Some(bytes) => decode_stored_key(&bytes, LOCATION),
        None => Err(Error::KeyUnavailable(format!(
            "the database key was written but cannot be found again in the {LOCATION}"
        ))),
    }
}

/// Any other target: there is no keystore binding, and plaintext is **not** a
/// fallback. See the module docs.
#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub fn load_or_create_key() -> Result<String> {
    Err(Error::KeyUnavailable(format!(
        "no keystore implementation for this platform ({}); the client-data store \
         refuses to open rather than fall back to plaintext",
        std::env::consts::OS
    )))
}

#[cfg(test)]
mod tests {
    use super::{
        decode_stored_key, hex_encode, random_hex_key, validate_hex_key, with_timeout, KEY_HEX_LEN,
    };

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

    #[test]
    fn stored_keys_are_trimmed_and_validated() {
        let key = "ab".repeat(32);
        // Trailing newline / padding from any backend is tolerated.
        assert_eq!(
            decode_stored_key(format!("  {key}\n").as_bytes(), "test store").unwrap(),
            key
        );
        // Corrupt content is `InvalidKey` (shape) or `KeyUnavailable` (UTF-8).
        for bad in [&b""[..], &b"too-short"[..], key[..60].as_bytes()] {
            assert!(matches!(
                decode_stored_key(bad, "test store"),
                Err(crate::Error::InvalidKey(_))
            ));
        }
        assert!(matches!(
            decode_stored_key(&[0xff, 0xfe], "test store"),
            Err(crate::Error::KeyUnavailable(message)) if message.contains("test store")
        ));
    }

    #[test]
    fn with_timeout_returns_finished_work_and_reports_a_hang() {
        use std::time::Duration;

        let done = with_timeout(Duration::from_secs(5), || Ok::<_, String>(7));
        assert_eq!(done, Ok(Ok(7)));

        let timed_out = with_timeout(Duration::from_millis(20), || {
            std::thread::sleep(Duration::from_millis(150));
            1
        });
        assert!(
            matches!(&timed_out, Err(reason) if reason.contains("timed out")),
            "expected a timeout, got {timed_out:?}"
        );
    }
}
