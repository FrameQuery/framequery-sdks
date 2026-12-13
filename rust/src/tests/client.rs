//! Unit tests beyond the conformance fixtures.

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use serde_json::{json, Value};

use super::harness::{ok, test_client, Options, Script};
use crate::error::parse_retry_after;
use crate::{AudioTrack, Error, ErrorKind, Job, JobState, ProcessingMode, Source, UploadSource};

const JOB_ID: &str = "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10";

fn job(state: &str, extra: &Value) -> Value {
    let mut d = json!({
        "jobId": JOB_ID, "state": state, "status": "X", "processingMode": "all",
        "format": { "tier": "standard" }, "metadata": {},
        "stages": { "ingest": { "status": "completed" }, "vision": { "status": "completed" },
                    "transcript": { "status": "completed" } },
    });
    for (k, v) in extra.as_object().into_iter().flatten() {
        d[k] = v.clone();
    }
    d
}

fn assert_send<T: Send>(_: &T) {}

#[tokio::test]
async fn missing_api_key_fails_before_any_request() {
    let script = Script::new([]);
    let (client, _) = test_client(&script, Options::default());
    let err = client.jobs().get(JOB_ID).await.unwrap_err();
    assert_eq!(err.kind(), Some(ErrorKind::Authentication));
    assert_eq!(err.as_api().unwrap().status(), None);
    assert!(err.to_string().contains("FRAMEQUERY_API_KEY"), "{err}");
    assert_eq!(script.count(), 0);
}

#[tokio::test]
async fn keyless_endpoints_never_send_a_key() {
    let script = Script::new([ok(json!({ "standard": ["mp4"] }))]);
    let options = Options {
        default_headers: vec![
            ("Authorization".into(), "Bearer leak".into()),
            ("X-API-Key".into(), "leak".into()),
            ("X-Trace".into(), "t1".into()),
        ],
        ..Options::key("fq_x")
    };
    let (client, _) = test_client(&script, options);
    client.formats().list().await.unwrap();
    let r = &script.requests()[0];
    assert!(r.header("authorization").is_none());
    assert!(r.header("x-api-key").is_none());
    assert_eq!(r.header("x-trace"), Some("t1"));
}

#[test]
fn user_agent_names_the_sdk_and_version() {
    let ua = crate::client::user_agent();
    assert!(ua.starts_with("framequery-rust/0.2.0 ("), "{ua}");
    assert_eq!(env!("CARGO_PKG_VERSION"), "0.2.0");
}

#[test]
fn debug_output_never_contains_the_api_key() {
    let client = crate::Client::builder()
        .api_key("fq_live_supersecret")
        .build()
        .unwrap();
    let rendered = format!("{client:?}");
    assert!(rendered.contains("Client"));
    assert!(!rendered.contains("supersecret"), "{rendered}");
    let builder = crate::Client::builder().api_key("fq_live_supersecret");
    assert!(!format!("{builder:?}").contains("supersecret"));
}

#[test]
fn futures_are_send() {
    let client = crate::Client::builder().api_key("k").build().unwrap();
    assert_send(&client.jobs().get(JOB_ID).send());
    assert_send(&client.jobs().wait(JOB_ID).send());
    assert_send(&client.jobs().create(UploadSource::bytes(vec![1])).send());
    assert_send(&client.process("https://x.test/a.mp4").send());
    assert_send(&client.jobs().list().into_stream());
}

fn process_script(final_job: Value) -> Arc<Script> {
    Script::new([
        ok(job("queued", &json!({}))),
        ok(job("processing", &json!({}))),
        ok(final_job),
        ok(
            json!({ "jobId": JOB_ID, "language": "en", "speakers": [], "text": "hi", "segments": [] }),
        ),
        ok(json!({ "jobId": JOB_ID, "scenes": [{ "index": 0, "startTime": 0, "endTime": 1.5 }] })),
    ])
}

#[tokio::test]
async fn process_url_creates_waits_and_fetches_results() {
    let script = process_script(job("completed", &json!({})));
    let (client, _) = test_client(&script, Options::key("fq_x"));
    let polls = Arc::new(Mutex::new(0));
    let counter = Arc::clone(&polls);
    let result = client
        .process("HTTPS://cdn.example.com/a.mp4")
        .processing_mode(ProcessingMode::All)
        .metadata([("k", "v")])
        .on_progress(move |_| *counter.lock().unwrap() += 1)
        .await
        .unwrap();
    assert_eq!(result.job.state, JobState::Completed);
    assert_eq!(result.transcript.unwrap().text, "hi");
    assert_eq!(result.scenes.unwrap()[0].end_time, 1.5);
    assert_eq!(*polls.lock().unwrap(), 2);
    let requests = script.requests();
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["url"], "HTTPS://cdn.example.com/a.mp4");
    assert_eq!(body["processingMode"], "all");
    assert_eq!(body["metadata"], json!({ "k": "v" }));
    assert!(requests[1].url.contains("include=none"));
}

#[tokio::test]
async fn process_skipped_stage_gives_none() {
    let final_job = job(
        "completed",
        &json!({ "stages": { "ingest": { "status": "completed" }, "vision": { "status": "skipped" },
                             "transcript": { "status": "completed" } } }),
    );
    let script = process_script(final_job);
    let (client, _) = test_client(&script, Options::key("fq_x"));
    let result = client
        .process("https://cdn.example.com/a.mp3")
        .await
        .unwrap();
    assert!(result.scenes.is_none());
    assert!(result.transcript.is_some());
    assert_eq!(script.count(), 4, "no scenes call");
}

#[tokio::test]
async fn process_terminal_failures() {
    let failed = job(
        "failed",
        &json!({ "error": { "code": "VISION_FAILED", "message": "m", "stage": "vision" } }),
    );
    for (final_job, code, stage) in [
        (failed, Some("VISION_FAILED"), Some("vision")),
        (job("expired", &json!({})), Some("EXPIRED"), None),
        (job("cancelled", &json!({})), None, None),
    ] {
        let script = Script::new([ok(job("queued", &json!({}))), ok(final_job)]);
        let (client, _) = test_client(&script, Options::key("fq_x"));
        let err = client
            .process("https://cdn.example.com/a.mp4")
            .await
            .unwrap_err();
        match &err {
            Error::JobFailed(e) => {
                assert_eq!(e.code(), code);
                assert_eq!(e.stage(), stage);
                assert!(err.to_string().contains(JOB_ID));
            }
            Error::JobCancelled(e) => {
                assert!(code.is_none());
                assert_eq!(e.job().state, JobState::Cancelled);
            }
            other => panic!("{other:?}"),
        }
        assert!(err.as_api().is_none());
    }
}

fn create_response(extra: &Value) -> Value {
    let mut fields = json!({
        "uploadUrl": "https://storage.example/put?sig=1",
        "uploadMethod": "PUT",
        "uploadHeaders": { "Content-Type": "application/octet-stream", "x-goog-if-generation-match": "0" },
    });
    for (k, v) in extra.as_object().into_iter().flatten() {
        fields[k] = v.clone();
    }
    ok(job("awaiting_upload", &fields))
}

#[tokio::test]
async fn create_uploads_bytes_with_the_signed_headers_only() {
    let data: Vec<u8> = (0..1000_u32).map(|i| (i % 251) as u8).collect();
    let script = Script::new([
        create_response(&json!({})),
        json!({ "status": 200, "headers": {} }),
    ]);
    let (client, _) = test_client(&script, Options::key("fq_x"));
    let progress: Arc<Mutex<Vec<(u64, Option<u64>)>>> = Arc::default();
    let sink = Arc::clone(&progress);
    let created = client
        .jobs()
        .create(data.clone())
        .on_upload_progress(move |sent, total| sink.lock().unwrap().push((sent, total)))
        .await
        .unwrap();
    assert_eq!(created.state, JobState::AwaitingUpload);
    assert!(created.upload.is_some());
    let requests = script.requests();
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["fileName"], "upload.bin");
    assert_eq!(body["fileSizeBytes"], 1000);
    assert_eq!(
        body["idempotencyKey"].as_str(),
        requests[0].header("idempotency-key")
    );
    let put = &requests[1];
    assert_eq!(
        (put.method.as_str(), put.url.as_str()),
        ("PUT", "https://storage.example/put?sig=1")
    );
    assert_eq!(put.body, data);
    assert!(put.header("authorization").is_none());
    assert_eq!(put.header("x-goog-if-generation-match"), Some("0"));
    assert_eq!(*progress.lock().unwrap(), vec![(1000, Some(1000))]);
}

#[tokio::test]
async fn replayed_create_with_expired_urls_reads_the_job() {
    for state in ["completed", "failed", "awaiting_upload", "expired"] {
        let replay = ok(job(
            "awaiting_upload",
            &json!({ "expiresInSeconds": 0, "maxUploadBytes": 1000 }),
        ));
        let script = Script::new([replay, ok(job(state, &json!({})))]);
        let (client, _) = test_client(&script, Options::key("fq_x"));
        let result = client.jobs().create(vec![1_u8]).idempotency_key("k").await;
        if matches!(state, "awaiting_upload" | "expired") {
            let err = result.unwrap_err();
            assert!(matches!(err, Error::Upload(_)), "{state}: {err:?}");
            assert!(err.to_string().contains("new idempotency key"), "{err}");
        } else {
            assert_eq!(result.unwrap().state.as_str(), state);
        }
        let methods: Vec<_> = script.requests().iter().map(|r| r.method.clone()).collect();
        assert_eq!(methods, ["POST", "GET"], "{state}");
    }
}

#[tokio::test]
async fn create_from_a_path_uploads_audio_tracks_first() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("A003_C008.mov");
    std::fs::write(&path, vec![7_u8; 300]).unwrap();
    let script = Script::new([
        create_response(&json!({
            "audioTrackUploadUrls": [{ "index": 0, "uploadUrl": "https://storage.example/track0" }],
            "audioUploadHeaders": { "Content-Type": "audio/wav" },
        })),
        json!({ "status": 200, "headers": {} }),
        json!({ "status": 200, "headers": {} }),
    ]);
    let (client, _) = test_client(&script, Options::key("fq_x"));
    client
        .jobs()
        .create(path.as_path())
        .audio_track(AudioTrack::file(UploadSource::bytes(b"lav".to_vec())).label("Host"))
        .await
        .unwrap();
    let requests = script.requests();
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(body["fileName"], "A003_C008.mov");
    assert_eq!(
        body["audioTracks"],
        json!([{ "fileName": "upload.bin", "label": "Host" }])
    );
    assert_eq!(requests[1].url, "https://storage.example/track0");
    assert_eq!(requests[1].body, b"lav");
    assert_eq!(requests[1].header("content-type"), Some("audio/wav"));
    assert_eq!(requests[2].body.len(), 300);
}

#[tokio::test]
async fn list_stops_when_has_more_is_false_even_with_a_cursor() {
    let script = Script::new([
        json!({ "status": 200, "body": { "data": [{ "jobId": "a" }], "hasMore": false, "nextCursor": "a" } }),
    ]);
    let (client, _) = test_client(&script, Options::key("fq_x"));
    let mut stream = client.jobs().list().into_stream();
    let mut n = 0;
    while let Some(job) = stream.next().await {
        job.unwrap();
        n += 1;
    }
    assert_eq!((n, script.count()), (1, 1));
}

#[tokio::test]
async fn list_stream_yields_the_error_last() {
    let script =
        Script::new([json!({ "status": 404, "body": { "error": "x", "code": "NOT_FOUND" } })]);
    let (client, _) = test_client(&script, Options::key("fq_x"));
    let mut stream = client.jobs().list().into_stream();
    let first = stream.next().await.unwrap();
    assert_eq!(first.unwrap_err().kind(), Some(ErrorKind::NotFound));
    assert!(stream.next().await.is_none());
}

#[test]
fn retry_after_accepts_http_dates() {
    let now = SystemTime::UNIX_EPOCH + Duration::from_secs(784_111_747); // Sun, 06 Nov 1994 08:49:07 GMT
    assert_eq!(
        parse_retry_after("Sun, 06 Nov 1994 08:49:37 GMT", now),
        Some(Duration::from_secs(30))
    );
    assert_eq!(
        parse_retry_after("1.5", now),
        Some(Duration::from_millis(1500))
    );
    assert_eq!(parse_retry_after("soon", now), None);
    assert_eq!(parse_retry_after("-1", now), None);
}

#[test]
fn models_are_lenient_and_keep_unknown_fields() {
    let job: Job = serde_json::from_value(json!({
        "jobId": 5, "state": "paused", "metadata": { "a": 1, "b": "x" }, "durationSeconds": "long",
        "billing": { "tier": "raw", "currency": "USD", "chargedCents": 7.0 }, "someFutureField": [1],
    }))
    .unwrap();
    assert_eq!(job.job_id, "");
    assert_eq!(job.state, JobState::Unknown("paused".into()));
    assert!(!job.state.is_known() && !job.is_terminal());
    assert_eq!(job.metadata.len(), 1);
    assert_eq!(job.duration_seconds, None);
    assert_eq!(job.billing.as_ref().unwrap().charged_cents, Some(7));
    assert_eq!(job.extra["someFutureField"], json!([1]));
    assert!(serde_json::from_value::<Job>(json!([1])).is_err());
    // Serialization gives the wire names back, unknown fields included.
    let wire = serde_json::to_value(&job).unwrap();
    assert_eq!(wire["state"], "paused");
    assert_eq!(wire["someFutureField"], json!([1]));
    assert_eq!(wire["billing"]["chargedCents"], 7);
}

#[test]
fn process_source_dispatch() {
    assert!(matches!(
        Source::from("https://x.test/a.mp4"),
        Source::Url(_)
    ));
    assert!(matches!(
        Source::from("HTTP://x.test/a.mp4"),
        Source::Url(_)
    ));
    assert!(matches!(Source::from("clip.mp4"), Source::Upload(_)));
    assert!(matches!(Source::from(vec![1_u8]), Source::Upload(_)));
}

#[test]
fn chunk_size_rounds_up_to_256_kib() {
    use crate::uploads::round_chunk_size;
    assert_eq!(round_chunk_size(1), 256 * 1024);
    assert_eq!(round_chunk_size(256 * 1024), 256 * 1024);
    assert_eq!(
        round_chunk_size(16 * 1024 * 1024 + 1),
        16 * 1024 * 1024 + 256 * 1024
    );
}

#[tokio::test]
async fn empty_error_fields_count_as_absent() {
    let script =
        Script::new([json!({ "status": 400, "headers": {}, "body": { "error": "", "code": "" } })]);
    let (client, _) = test_client(&script, Options::key("fq_x"));
    let err = client.jobs().get(JOB_ID).await.unwrap_err();
    let api = err.as_api().unwrap();
    assert_eq!(api.message(), "HTTP 400");
    assert_eq!(api.code(), None);
    assert_eq!(api.doc_url(), None);
    assert_eq!(api.kind(), ErrorKind::InvalidRequest);
}
