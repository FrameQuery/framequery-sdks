//! Conformance and unit tests (in-crate, so they can swap the transport and the clock).

#![expect(
    clippy::float_cmp,
    clippy::large_enum_variant,
    clippy::needless_pass_by_value,
    clippy::too_many_lines,
    clippy::type_complexity,
    reason = "test code: exact float fixtures, one-shot result enums, long table-driven tests"
)]

mod client;
mod conformance;
mod e2e;
mod harness;
