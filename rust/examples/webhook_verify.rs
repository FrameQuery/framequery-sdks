//! Verifies a webhook delivery read from stdin (the raw body) with headers from the environment.
//!
//! ```text
//! FRAMEQUERY_WEBHOOK_SECRET=whsec_... WEBHOOK_ID=... WEBHOOK_TIMESTAMP=... WEBHOOK_SIGNATURE=... \
//!     cargo run --example webhook_verify < body.json
//! ```

use std::io::Read;

use framequery::{webhooks, Error};

fn main() -> framequery::Result<()> {
    let mut body = Vec::new();
    std::io::stdin().read_to_end(&mut body).expect("read stdin");
    let env = |name: &str| std::env::var(name).unwrap_or_default();
    let headers = vec![
        ("webhook-id", env("WEBHOOK_ID")),
        ("webhook-timestamp", env("WEBHOOK_TIMESTAMP")),
        ("webhook-signature", env("WEBHOOK_SIGNATURE")),
    ];
    // In a server, pass the raw request body and its HeaderMap; respond 2xx within 10 s.
    match webhooks::unwrap(&body, &headers, "") {
        Ok(event) => println!(
            "{} {}: job {} is {}",
            event.id, event.r#type, event.data.job_id, event.data.state
        ),
        Err(Error::WebhookVerification(e)) => eprintln!("rejected: {}", e.reason()),
        Err(e) => return Err(e),
    }
    Ok(())
}
