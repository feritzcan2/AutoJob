#[derive(Debug, thiserror::Error, Clone, Copy, PartialEq, Eq)]
pub enum PreparationError {
    #[error("an existing runtime ownership record conflicts with resume")]
    RuntimeConflict,
    #[error("the resume PTY could not be started")]
    PtySpawnFailed,
    #[error("the original resume target is no longer available")]
    TargetUnavailable,
    #[error("the provider rejected runtime preparation")]
    ProviderRejected,
    #[error("the provider runtime exited during startup")]
    ProviderExitedDuringStart,
    #[error("the provider runtime did not start in time")]
    ProviderStartTimedOut,
    #[error("the provider history is damaged and requires explicit repair")]
    ProviderHistoryDamaged,
    #[error("daemon shutdown interrupted resume preparation")]
    DaemonInterrupted,
    #[error("exact runtime absence could not be proven")]
    RuntimeOwnershipUncertain,
}

#[derive(Debug, thiserror::Error, Clone, Copy, PartialEq, Eq)]
#[error("exact runtime absence could not be proven")]
pub struct ReapError;

/// Bound of the diagnostic detail attached to a preparation failure.
pub const PREPARATION_DETAIL_LIMIT: usize = 600;

/// A preparation error plus a bounded, scrubbed description of the stage that
/// failed. Its text is the error's own text, followed by `": <detail>"` when a
/// detail is known, so callers matching the error text as a prefix keep
/// working.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparationFailure {
    error: PreparationError,
    detail: Option<String>,
}

impl PreparationFailure {
    pub fn new(error: PreparationError, detail: impl Into<String>) -> Self {
        let detail = scrub_preparation_detail(&detail.into(), home_directory().as_deref());
        Self {
            error,
            detail: (!detail.is_empty()).then_some(detail),
        }
    }

    pub fn error(&self) -> PreparationError {
        self.error
    }

    pub fn detail(&self) -> Option<&str> {
        self.detail.as_deref()
    }

    /// Keeps the detail of a failure whose error is replaced, for example when
    /// cleanup after the failure could not prove the runtime absent.
    pub fn with_error(mut self, error: PreparationError) -> Self {
        self.error = error;
        self
    }
}

impl From<PreparationError> for PreparationFailure {
    fn from(error: PreparationError) -> Self {
        Self {
            error,
            detail: None,
        }
    }
}

impl PartialEq<PreparationError> for PreparationFailure {
    fn eq(&self, other: &PreparationError) -> bool {
        self.error == *other
    }
}

impl std::fmt::Display for PreparationFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.detail {
            Some(detail) => write!(formatter, "{}: {detail}", self.error),
            None => write!(formatter, "{}", self.error),
        }
    }
}

impl std::error::Error for PreparationFailure {}

fn home_directory() -> Option<String> {
    ["USERPROFILE", "HOME"]
        .into_iter()
        .filter_map(std::env::var_os)
        .filter_map(|value| value.into_string().ok())
        .map(|value| value.trim_end_matches(['/', '\\']).to_owned())
        .find(|value| value.len() > 3)
}

/// Makes provider output safe and short enough for an error report: one line,
/// no terminal escapes, the user's home directory shown as `~`, anything that
/// looks like a credential replaced, and at most
/// [`PREPARATION_DETAIL_LIMIT`] bytes (keeping the end, where a failing
/// process prints its cause).
pub fn scrub_preparation_detail(text: &str, home: Option<&str>) -> String {
    let mut line = String::with_capacity(text.len().min(4 * PREPARATION_DETAIL_LIMIT));
    let mut characters = text.chars().peekable();
    while let Some(character) = characters.next() {
        if character == '\u{1b}' {
            skip_escape_sequence(&mut characters);
        } else if character.is_control() || character.is_whitespace() {
            if !line.is_empty() && !line.ends_with(' ') {
                line.push(' ');
            }
        } else {
            line.push(character);
        }
    }
    let mut line = line.trim().to_owned();
    if let Some(home) = home.filter(|home| home.len() > 3) {
        for variant in [
            home.to_owned(),
            home.replace('\\', "/"),
            home.replace('/', "\\"),
        ] {
            line = replace_ignoring_ascii_case(&line, &variant, "~");
        }
    }
    let line = redact_credentials(&line);
    bound_from_end(&line, PREPARATION_DETAIL_LIMIT)
}

fn skip_escape_sequence(characters: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    match characters.next() {
        Some('[') => {
            for character in characters.by_ref() {
                if ('\u{40}'..='\u{7e}').contains(&character) {
                    break;
                }
            }
        }
        Some(']') => {
            while let Some(character) = characters.next() {
                if character == '\u{7}' {
                    break;
                }
                if character == '\u{1b}' {
                    characters.next_if_eq(&'\\');
                    break;
                }
            }
        }
        _ => {}
    }
}

fn replace_ignoring_ascii_case(text: &str, pattern: &str, replacement: &str) -> String {
    if pattern.is_empty() {
        return text.to_owned();
    }
    // ASCII lowercasing keeps byte offsets, so matches index the original.
    let haystack = text.to_ascii_lowercase();
    let needle = pattern.to_ascii_lowercase();
    let mut result = String::with_capacity(text.len());
    let mut start = 0;
    while let Some(offset) = haystack[start..].find(&needle) {
        let at = start + offset;
        result.push_str(&text[start..at]);
        result.push_str(replacement);
        start = at + needle.len();
    }
    result.push_str(&text[start..]);
    result
}

const REDACTED: &str = "[redacted]";
const CREDENTIAL_NAMES: [&str; 9] = [
    "token",
    "key",
    "secret",
    "password",
    "passwd",
    "authorization",
    "bearer",
    "cookie",
    "credential",
];

fn names_credential(word: &str) -> bool {
    let word = word.to_ascii_lowercase();
    CREDENTIAL_NAMES.iter().any(|name| word.contains(name))
}

fn redact_credentials(line: &str) -> String {
    let mut words = Vec::new();
    let mut redact_next = false;
    for word in line.split(' ') {
        if redact_next && !word.is_empty() {
            words.push(REDACTED.to_owned());
            redact_next = false;
            continue;
        }
        if let Some(at) = word.find(['=', ':'])
            && names_credential(&word[..at])
            && !word[at + 1..].starts_with("//")
        {
            let value = &word[at + 1..];
            if value.is_empty() {
                redact_next = true;
                words.push(word.to_owned());
            } else {
                words.push(format!("{}{REDACTED}", &word[..=at]));
            }
            continue;
        }
        let bare = word.trim_matches(|character: char| !character.is_alphanumeric());
        if bare.eq_ignore_ascii_case("bearer") || bare.eq_ignore_ascii_case("basic") {
            redact_next = true;
            words.push(word.to_owned());
            continue;
        }
        words.push(redact_secret_runs(word));
    }
    words.join(" ")
}

/// Replaces long runs of token characters that mix letters and digits, the
/// shape of API keys, access tokens and JWT segments.
fn redact_secret_runs(word: &str) -> String {
    const MIN_SECRET_RUN: usize = 24;
    fn flush(run: &mut String, result: &mut String) {
        let secret = run.len() >= MIN_SECRET_RUN
            && run.chars().any(|character| character.is_ascii_digit())
            && run.chars().any(|character| character.is_ascii_alphabetic());
        result.push_str(if secret { REDACTED } else { run.as_str() });
        run.clear();
    }
    let mut result = String::with_capacity(word.len());
    let mut run = String::new();
    for character in word.chars() {
        if character.is_ascii_alphanumeric() || "-_+=".contains(character) {
            run.push(character);
        } else {
            flush(&mut run, &mut result);
            result.push(character);
        }
    }
    flush(&mut run, &mut result);
    result
}

fn bound_from_end(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let marker = "...";
    let mut start = text.len() - (limit - marker.len());
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("{marker}{}", &text[start..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_text_keeps_the_error_text_as_its_prefix() {
        let plain = PreparationFailure::from(PreparationError::ProviderStartTimedOut);
        assert_eq!(
            plain.to_string(),
            "the provider runtime did not start in time"
        );
        let detailed = PreparationFailure::new(
            PreparationError::ProviderExitedDuringStart,
            "exited with code 1; stderr: error: unknown flag",
        );
        assert_eq!(
            detailed.to_string(),
            "the provider runtime exited during startup: exited with code 1; stderr: error: unknown flag"
        );
        assert_eq!(detailed, PreparationError::ProviderExitedDuringStart);
        let replaced = detailed.with_error(PreparationError::RuntimeOwnershipUncertain);
        assert!(
            replaced
                .to_string()
                .starts_with("exact runtime absence could not be proven: exited with code 1")
        );
        assert_eq!(
            PreparationFailure::new(PreparationError::ProviderRejected, " \n ").detail(),
            None
        );
    }

    #[test]
    fn detail_hides_the_home_directory_and_credentials() {
        let text = concat!(
            "Error at C:\\Users\\Jane\\AppData\\Roaming\\npm\\codex.cmd\r\n",
            "\u{1b}[31mfailed\u{1b}[0m reading c:/users/jane/.codex/auth.json\n",
            "OPENAI_API_KEY=sk-proj-abcdEFGH1234ijklMNOP5678 ",
            "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9xyz123 ",
            "token: abc api_key=short request 0f8fa1d2-c3b4-45a6-9b7c-1234567890ab"
        );
        let scrubbed = scrub_preparation_detail(text, Some("C:\\Users\\Jane"));
        assert_eq!(
            scrubbed,
            concat!(
                "Error at ~\\AppData\\Roaming\\npm\\codex.cmd failed reading ~/.codex/auth.json ",
                "OPENAI_API_KEY=[redacted] Authorization: [redacted] [redacted] ",
                "token: [redacted] api_key=[redacted] request [redacted]"
            )
        );
        assert!(!scrubbed.contains("Jane") && !scrubbed.contains("sk-proj"));
    }

    #[test]
    fn detail_keeps_ordinary_text_and_the_end_of_long_output() {
        assert_eq!(
            scrub_preparation_detail("listening on ws://127.0.0.1:4500 (version 0.98.0)", None),
            "listening on ws://127.0.0.1:4500 (version 0.98.0)"
        );
        let long = format!("{}\u{fc} the cause", "x ".repeat(800));
        let bounded = scrub_preparation_detail(&long, None);
        assert!(bounded.len() <= PREPARATION_DETAIL_LIMIT);
        assert!(bounded.starts_with("...") && bounded.ends_with("\u{fc} the cause"));
    }
}
