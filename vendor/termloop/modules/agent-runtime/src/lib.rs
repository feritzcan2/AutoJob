#![forbid(unsafe_code)]
mod codex;
pub mod delivery;
mod errors;
pub mod observation_ingress;
mod session;
pub use codex::{CodexRuntime, start_codex_runtime};
pub use errors::{
    PREPARATION_DETAIL_LIMIT, PreparationError, PreparationFailure, ReapError,
    scrub_preparation_detail,
};
pub use session::{PreparedAgentTerminal, spawn_agent_terminal};
mod observation;
pub mod queue;
pub mod readiness;
pub use observation::{SessionObservation, observation_token_matches};
pub mod hook_forwarder;

mod composer_echo;
mod observed_session;
mod unframed_paste;
pub use observed_session::ObservedSession;
