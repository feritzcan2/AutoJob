//! Composer echo check for Codex on hosts without bracketed paste.
//!
//! Windows ConPTY has no bracketed paste, so Codex reads a generated paste as
//! a burst of key presses. It draws nothing while it collects the burst, and
//! an Enter that arrives during the burst (or shortly after it) becomes a
//! newline in the draft instead of a submit. Screen quiet alone can pass while
//! Codex is still collecting a long message, so before the submit Enter the
//! delivery waits, bounded and cancellable, until the composer has drawn the
//! end of the message: its last characters, or the placeholder Codex shows
//! for a large paste of the message's length.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use termloop_terminal::{TerminalEvent, TerminalSubscription};

/// Characters of the message's last line that must appear on screen.
const TAIL_CHARACTERS: usize = 16;
/// Codex replaces a paste of more than this many characters by a placeholder.
const LARGE_PASTE_CHARACTERS: usize = 1000;
const PLACEHOLDER_PREFIX: &[u8] = b"[PastedContent";
const PLACEHOLDER_SUFFIX: &[u8] = b"chars";
/// Rendered text kept for matching; matches only need the newest output.
const RETAINED_TEXT_BYTES: usize = 16 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(20);

#[derive(Clone, Copy, Default)]
enum Escape {
    #[default]
    None,
    Started,
    Csi,
    String,
    StringEscape,
    Intermediate,
}

/// Watches rendered output for the end of one generated message. Output is
/// reduced to its visible characters without whitespace, so cursor moves,
/// styling and line wrapping do not split a match.
pub(crate) struct ComposerEcho {
    tail: Vec<u8>,
    large_paste_characters: Option<usize>,
    text: Vec<u8>,
    escape: Escape,
    seen: bool,
}

impl ComposerEcho {
    pub(crate) fn new(message: &[u8]) -> Self {
        let message = String::from_utf8_lossy(message);
        let last_line = message
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("");
        let visible: Vec<char> = last_line
            .chars()
            .filter(|character| !character.is_whitespace() && !character.is_control())
            .collect();
        let tail: String = visible[visible.len().saturating_sub(TAIL_CHARACTERS)..]
            .iter()
            .collect();
        let characters = message.replace("\r\n", "\n").chars().count();
        Self {
            tail: tail.into_bytes(),
            large_paste_characters: (characters > LARGE_PASTE_CHARACTERS).then_some(characters),
            text: Vec::new(),
            escape: Escape::None,
            seen: false,
        }
    }

    pub(crate) fn seen(&self) -> bool {
        self.seen
    }

    /// Adds rendered output and reports whether the message end has appeared.
    pub(crate) fn push(&mut self, output: &[u8]) -> bool {
        if self.seen {
            return true;
        }
        let before = self.text.len();
        for &byte in output {
            self.escape = match (self.escape, byte) {
                (Escape::None, 0x1b) => Escape::Started,
                (Escape::None, byte) => {
                    if byte > b' ' && byte != 0x7f {
                        self.text.push(byte);
                    }
                    Escape::None
                }
                (Escape::Started, b'[') => Escape::Csi,
                (Escape::Started, b']' | b'P' | b'_' | b'^' | b'X') => Escape::String,
                (Escape::Started, b' '..=b'/') => Escape::Intermediate,
                (Escape::Started, _) | (Escape::Intermediate, _) => Escape::None,
                (Escape::Csi, 0x40..=0x7e) => Escape::None,
                (Escape::Csi, _) => Escape::Csi,
                (Escape::String, 0x07) => Escape::None,
                (Escape::String, 0x1b) => Escape::StringEscape,
                (Escape::String, _) => Escape::String,
                (Escape::StringEscape, _) => Escape::None,
            };
        }
        let lookback = self.tail.len().max(PLACEHOLDER_PREFIX.len() + 24);
        let from = before.saturating_sub(lookback);
        self.seen = self.matches(&self.text[from..]);
        if self.text.len() > RETAINED_TEXT_BYTES {
            let excess = self.text.len() - RETAINED_TEXT_BYTES / 2;
            self.text.drain(..excess);
        }
        self.seen
    }

    fn matches(&self, text: &[u8]) -> bool {
        if !self.tail.is_empty()
            && text
                .windows(self.tail.len())
                .any(|window| window == self.tail.as_slice())
        {
            return true;
        }
        let Some(expected) = self.large_paste_characters else {
            return false;
        };
        // Codex counts the characters it received; keys that a console turns
        // into other input (tabs, line ends) may shift that count slightly.
        let tolerance = (expected / 20).min(256);
        let mut rest = text;
        while let Some(at) = find(rest, PLACEHOLDER_PREFIX) {
            rest = &rest[at + PLACEHOLDER_PREFIX.len()..];
            let digits = rest.iter().take_while(|byte| byte.is_ascii_digit()).count();
            if digits == 0 || !rest[digits..].starts_with(PLACEHOLDER_SUFFIX) {
                continue;
            }
            let shown = std::str::from_utf8(&rest[..digits])
                .ok()
                .and_then(|digits| digits.parse::<usize>().ok());
            if shown.is_some_and(|shown| shown.abs_diff(expected) <= tolerance) {
                return true;
            }
        }
        false
    }
}

fn find(text: &[u8], pattern: &[u8]) -> Option<usize> {
    text.windows(pattern.len())
        .position(|window| window == pattern)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EchoWait {
    /// The message end appeared; `already` when it was on screen before the
    /// wait started.
    Seen {
        already: bool,
    },
    TimedOut,
    Cancelled,
    Closed,
}

/// Waits until `echo` has seen the message end in `output`, at most `timeout`.
pub(crate) fn wait_for_composer_echo(
    output: &mut TerminalSubscription,
    echo: &mut ComposerEcho,
    cancel: &AtomicBool,
    timeout: Duration,
) -> EchoWait {
    let deadline = Instant::now() + timeout;
    let mut first = true;
    loop {
        loop {
            match output.try_recv() {
                Ok(Some(TerminalEvent::Output(bytes))) => {
                    echo.push(&bytes);
                }
                Ok(Some(TerminalEvent::Gap(_))) => {}
                Ok(Some(TerminalEvent::Eof)) => return EchoWait::Closed,
                Ok(None) => break,
                // Missed output can no longer be matched; keep reading.
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => return EchoWait::Closed,
            }
        }
        if echo.seen() {
            return EchoWait::Seen { already: first };
        }
        first = false;
        if cancel.load(Ordering::Acquire) {
            return EchoWait::Cancelled;
        }
        if Instant::now() >= deadline {
            return EchoWait::TimedOut;
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sees_the_last_line_through_styling_cursor_moves_and_wrapping() {
        let mut echo = ComposerEcho::new(
            b"Open the listing and read it.\n\nThen report the result to the user.\n",
        );
        assert!(!echo.push(b"\x1b[?25l\x1b[12;3H\xe2\x80\xba Open the listing and read it."));
        assert!(!echo.push(b"\x1b]0;codex\x07\x1b[13;3HThen report the re"));
        assert!(echo.push(b"\x1b[14;3H\x1b[1msult to\x1b[0m the user.\x1b[?25h"));
        assert!(echo.push(b"anything later"));
    }

    #[test]
    fn a_partial_message_is_not_seen() {
        let mut echo = ComposerEcho::new(b"First part of the task. Final instruction here.");
        assert!(!echo.push(b"First part of the task. Final instru"));
        assert!(!echo.push(b"\x1b[2K"));
        assert!(echo.push(b"ction here."));
    }

    #[test]
    fn accepts_the_large_paste_placeholder_only_for_the_whole_message() {
        let message = format!("{}\nlast line of the task", "word ".repeat(600));
        let characters = message.chars().count();
        let mut echo = ComposerEcho::new(message.as_bytes());
        assert!(!echo.push(b"\x1b[5;3H[Pasted Content 1024 chars]"));
        assert!(
            echo.push(format!("\x1b[5;3H[Pasted\x1b[1C Content {characters} chars]").as_bytes())
        );

        let mut short = ComposerEcho::new(b"a short message");
        assert!(!short.push(b"[Pasted Content 15 chars]"));
    }

    fn printing_terminal(id: &str, text: &str) -> termloop_terminal::TerminalService {
        let terminal = termloop_terminal::TerminalService::default();
        let (program, args) = if cfg!(windows) {
            let script =
                format!("ping -n 2 127.0.0.1 >NUL & echo {text} & ping -n 4 127.0.0.1 >NUL");
            ("cmd", vec!["/C".to_owned(), script])
        } else {
            let script = format!("sleep 1; echo {text}; sleep 3");
            ("/bin/sh", vec!["-c".to_owned(), script])
        };
        terminal
            .spawn(termloop_terminal::PtySpawnSpec {
                session_id: id.to_owned(),
                runtime_epoch: 1,
                program: program.to_owned(),
                args,
                cwd: std::env::temp_dir().display().to_string(),
                environment: termloop_platform::LaunchEnvironment::os_baseline(),
                recent_output_replay: true,
            })
            .unwrap();
        // ConPTY holds the child until its cursor position query is answered.
        let mut queries = terminal.subscribe(id, 1).unwrap();
        let (responder, session) = (terminal.clone(), id.to_owned());
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                match queries.try_recv() {
                    Ok(Some(TerminalEvent::Output(bytes)))
                        if bytes.windows(4).any(|window| window == b"\x1b[6n") =>
                    {
                        let _ = responder.input(
                            &session,
                            termloop_terminal::HEADLESS_CURSOR_POSITION_REPORT,
                        );
                        return;
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                    Err(_) => return,
                }
            }
        });
        terminal
    }

    #[test]
    fn wait_sees_later_output_and_stays_bounded_and_cancellable() {
        let terminal = printing_terminal("composer-echo-seen", "task text ends here");
        let mut output = terminal
            .subscribe_with_replay_options("composer-echo-seen", 1, 0, 16 * 1024)
            .unwrap();
        let cancel = AtomicBool::new(false);
        let mut echo = ComposerEcho::new(b"task text ends here");
        assert_eq!(
            wait_for_composer_echo(&mut output, &mut echo, &cancel, Duration::from_millis(100)),
            EchoWait::TimedOut
        );
        assert_eq!(
            wait_for_composer_echo(&mut output, &mut echo, &cancel, Duration::from_secs(20)),
            EchoWait::Seen { already: false }
        );
        let mut never = ComposerEcho::new(b"text that is never printed");
        cancel.store(true, Ordering::Release);
        let started = Instant::now();
        assert_eq!(
            wait_for_composer_echo(&mut output, &mut never, &cancel, Duration::from_secs(20)),
            EchoWait::Cancelled
        );
        assert!(started.elapsed() < Duration::from_secs(1));
        let _ = terminal.terminate("composer-echo-seen");
    }
}
