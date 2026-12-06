//! Read pi session files and measure the compactions in them.
//!
//! The tool reads local files only. It makes no network request, and it prints no summary text.

pub mod compaction;
pub mod reader;
pub mod session;
