//! Processes a file or URL and prints its transcript and scenes.
//!
//! ```text
//! FRAMEQUERY_API_KEY=YOUR_API_KEY cargo run --example quickstart -- interview.mp4
//! ```

use framequery::{Client, Error, ErrorKind, Format};

#[tokio::main]
async fn main() -> framequery::Result<()> {
    let source = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "https://cdn.example.com/keynote.mp4".to_owned());
    let client = Client::from_env()?; // reads FRAMEQUERY_API_KEY

    // Keyless: what would an hour of footage cost?
    let estimate = client.pricing().estimate(3600.0).await?;
    println!("one hour costs {} cents", estimate.cents);

    let result = client
        .process(source.as_str())
        .metadata([("source", "quickstart")])
        .on_progress(|job| println!("  {} (vision {})", job.state, job.stages.vision.status))
        .on_upload_progress(|sent, total| println!("  uploaded {sent}/{total:?} bytes"))
        .await;
    let result = match result {
        Ok(result) => result,
        Err(Error::JobFailed(e)) => {
            eprintln!(
                "job {} failed: {:?} at {:?}",
                e.job().job_id,
                e.code(),
                e.stage()
            );
            return Ok(());
        }
        Err(Error::Api(e)) if e.kind() == ErrorKind::RateLimit => {
            eprintln!(
                "rate limited; retry in {:?} (request {:?})",
                e.retry_after(),
                e.request_id()
            );
            return Ok(());
        }
        Err(e) => return Err(e),
    };

    if let Some(transcript) = &result.transcript {
        println!("Transcript: {}", transcript.text);
        let srt = client
            .jobs()
            .transcript_text(result.job.job_id.clone(), Format::Srt)
            .await?;
        println!("{srt}");
    }
    for scene in result.scenes.unwrap_or_default() {
        println!(
            "[{:6.1}s - {:6.1}s] {}",
            scene.start_time,
            scene.end_time,
            scene.description.unwrap_or_default()
        );
    }
    Ok(())
}
