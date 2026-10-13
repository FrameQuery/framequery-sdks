//! Runs every case of every `conformance/*.json` file (DESIGN.md section 14).

use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use serde_json::{json, Value};

use super::harness::{
    assert_matches, batch_view, cases, fixture, job_view, name, page_view, test_client, view,
    with_request_id, Args, Options, Script,
};
use crate::client::{
    Client, BACKOFF_JITTER, DEFAULT_MAX_RETRIES, INITIAL_BACKOFF, MAX_BACKOFF, MAX_RETRY_AFTER,
};
use crate::error::{ApiError, Error, ErrorKind};
use crate::json::Obj;
use crate::models::{
    BatchClip, BatchMode, Format, Job, JobState, ProcessingMode, Scene, Transcript,
};
use crate::webhooks::{self, VerifyOptions};
use crate::{AudioTrack, UploadSource};

const COVERED: [&str; 10] = [
    "errors.json",
    "job_states.json",
    "pagination.json",
    "polling.json",
    "pricing_estimate.json",
    "requests.json",
    "retry.json",
    "transcript_parsing.json",
    "uploads.json",
    "webhooks.json",
];

#[test]
fn every_conformance_file_is_covered() {
    let mut present: Vec<String> = std::fs::read_dir(super::harness::conformance_dir())
        .unwrap()
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| {
            std::path::Path::new(n)
                .extension()
                .is_some_and(|e| e == "json")
        })
        .collect();
    present.sort();
    assert_eq!(
        present, COVERED,
        "add a test for every new conformance file"
    );
    for file in COVERED {
        assert_eq!(fixture(file)["version"], json!(1), "{file}");
    }
}

// ------------------------------------------------------------------------------------------------
// Operations

fn processing_mode(s: &str) -> ProcessingMode {
    match s {
        "all" => ProcessingMode::All,
        "transcript" => ProcessingMode::Transcript,
        "vision" => ProcessingMode::Vision,
        other => panic!("unknown processing mode {other}"),
    }
}

/// The result of one operation, as a fixture-comparable view.
fn result_view(value: Outcome) -> Value {
    match value {
        Outcome::Job(job) => job_view(&job),
        Outcome::Page(page) => page_view(&page),
        Outcome::Text(text) => json!({ "text": text }),
        Outcome::Transcript(t) => with_request_id(view(&t), t.request_id.as_ref()),
        Outcome::Scenes(scenes) => json!({ "scenes": view(&scenes) }),
        Outcome::Batch(batch) => batch_view(&batch),
        Outcome::Pricing(p) => with_request_id(view(&p), p.request_id.as_ref()),
        Outcome::Estimate(e) => with_request_id(view(&e), e.request_id.as_ref()),
        Outcome::Formats(f) => with_request_id(view(&f), f.request_id.as_ref()),
        Outcome::Quota(q) => with_request_id(view(&q), q.request_id.as_ref()),
        Outcome::Deliveries(d) => json!({ "deliveries": view(&d) }),
        Outcome::TestResult(r) => with_request_id(view(&r), r.request_id.as_ref()),
    }
}

enum Outcome {
    Job(Job),
    Page(crate::JobPage),
    Text(String),
    Transcript(Transcript),
    Scenes(Vec<Scene>),
    Batch(crate::Batch),
    Pricing(crate::Pricing),
    Estimate(crate::PriceEstimate),
    Formats(crate::Formats),
    Quota(crate::Quota),
    Deliveries(Vec<crate::WebhookDelivery>),
    TestResult(crate::WebhookTestResult),
}

fn audio_tracks(items: Option<Value>, context: &str) -> Vec<AudioTrack> {
    let Some(Value::Array(items)) = items else {
        return Vec::new();
    };
    items
        .iter()
        .map(|item| {
            let mut a = Args::new(item, context);
            let mut track = AudioTrack::url(a.str("url").unwrap_or_default());
            if let Some(v) = a.str("file_name") {
                track = track.file_name(v);
            }
            if let Some(v) = a.str("label") {
                track = track.label(v);
            }
            if let Some(v) = a.str("sync_mode") {
                track = track.sync_mode(v);
            }
            if let Some(v) = a.take("offset_ms") {
                track = track.offset_ms(v.as_i64().unwrap());
            }
            if let Some(v) = a.take("per_channel_transcription") {
                track = track.per_channel_transcription(v.as_bool().unwrap());
            }
            if let Some(Value::Array(ch)) = a.take("channels") {
                track = track.channels(ch.iter().map(|c| c.as_u64().unwrap() as u32));
            }
            if let Some(v) = a.str("download_token") {
                track = track.download_token(v);
            }
            a.done();
            track
        })
        .collect()
}

async fn call(client: &Client, op: &str, args: &Value, context: &str) -> crate::Result<Outcome> {
    let mut a = Args::new(args, context);
    let out = match op {
        "jobs.get" => {
            let mut b = client.jobs().get(a.str("job_id").unwrap());
            if let Some(include) = a.str("include") {
                b = b.include(include);
            }
            Outcome::Job(b.await?)
        }
        "jobs.cancel" => Outcome::Job(client.jobs().cancel(&a.str("job_id").unwrap()).await?),
        "jobs.create_from_url" => {
            let mut b = client.jobs().create_from_url(a.str("url").unwrap());
            if let Some(v) = a.str("file_name") {
                b = b.file_name(v);
            }
            if let Some(v) = a.str("download_token") {
                b = b.download_token(v);
            }
            if let Some(v) = a.str("provider") {
                b = b.provider(v);
            }
            if let Some(v) = a.str("processing_mode") {
                b = b.processing_mode(processing_mode(&v));
            }
            if let Some(v) = a.str("callback_url") {
                b = b.callback_url(v);
            }
            if let Some(v) = a.map("metadata") {
                b = b.metadata(v);
            }
            for track in audio_tracks(a.take("audio_tracks"), context) {
                b = b.audio_track(track);
            }
            if let Some(v) = a.str("idempotency_key") {
                b = b.idempotency_key(v);
            }
            Outcome::Job(b.await?)
        }
        "jobs.create_upload" => {
            let mut b = client.jobs().create_upload(a.str("file_name").unwrap());
            if let Some(v) = a.u64("file_size_bytes") {
                b = b.file_size_bytes(v);
            }
            if let Some(v) = a.str("processing_mode") {
                b = b.processing_mode(processing_mode(&v));
            }
            if let Some(v) = a.map("metadata") {
                b = b.metadata(v);
            }
            Outcome::Job(b.await?)
        }
        "jobs.transcript" => {
            let id = a.str("job_id").unwrap();
            let track = a.u64("track").map(|t| t as u32);
            if let Some(format) = a.str("format") {
                let format = match format.as_str() {
                    "srt" => Format::Srt,
                    "vtt" => Format::Vtt,
                    "txt" => Format::Txt,
                    other => panic!("unknown format {other}"),
                };
                let mut b = client.jobs().transcript_text(id, format);
                if let Some(t) = track {
                    b = b.track(t);
                }
                Outcome::Text(b.await?)
            } else {
                let mut b = client.jobs().transcript(id);
                if let Some(t) = track {
                    b = b.track(t);
                }
                Outcome::Transcript(b.await?)
            }
        }
        "jobs.scenes" => Outcome::Scenes(client.jobs().scenes(&a.str("job_id").unwrap()).await?),
        "jobs.list" => Outcome::Page(list_builder(client, &mut a).await?),
        "batches.create" => {
            let clips: Vec<BatchClip> = a
                .take("clips")
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default()
                .iter()
                .map(|item| {
                    let mut c = Args::new(item, context);
                    let mut clip = BatchClip::new(c.str("source_url").unwrap());
                    if let Some(v) = c.str("file_name") {
                        clip = clip.file_name(v);
                    }
                    if let Some(v) = c.str("download_token") {
                        clip = clip.download_token(v);
                    }
                    if let Some(v) = c.str("provider") {
                        clip = clip.provider(v);
                    }
                    if let Some(v) = c.map("metadata") {
                        clip = clip.metadata(v);
                    }
                    c.done();
                    clip
                })
                .collect();
            let mut b = client.batches().create(clips);
            if let Some(mode) = a.str("mode") {
                b = b.mode(if mode == "continuous" {
                    BatchMode::Continuous
                } else {
                    BatchMode::Independent
                });
            }
            if let Some(v) = a.str("processing_mode") {
                b = b.processing_mode(processing_mode(&v));
            }
            if let Some(v) = a.str("callback_url") {
                b = b.callback_url(v);
            }
            if let Some(v) = a.map("metadata") {
                b = b.metadata(v);
            }
            if let Some(v) = a.str("idempotency_key") {
                b = b.idempotency_key(v);
            }
            Outcome::Batch(b.await?)
        }
        "pricing.get" => Outcome::Pricing(client.pricing().get().await?),
        "pricing.estimate" => {
            let mut b = client
                .pricing()
                .estimate(a.f64("duration_seconds").unwrap());
            if let Some(v) = a.str("processing_mode") {
                b = b.processing_mode(processing_mode(&v));
            }
            if let Some(v) = a.str("tier") {
                b = b.tier(v);
            }
            if let Some(v) = a.u64("audio_tracks") {
                b = b.audio_tracks(v as u32);
            }
            if let Some(v) = a.u64("prior_usage_seconds") {
                b = b.prior_usage_seconds(v);
            }
            Outcome::Estimate(b.await?)
        }
        "formats.list" => Outcome::Formats(client.formats().list().await?),
        "quota.get" => Outcome::Quota(client.quota().get().await?),
        "webhooks.list_deliveries" => {
            let mut b = client.webhooks().list_deliveries();
            if let Some(v) = a.str("job_id") {
                b = b.job_id(v);
            }
            Outcome::Deliveries(b.await?)
        }
        "webhooks.send_test" => {
            Outcome::TestResult(client.webhooks().send_test(&a.str("url").unwrap()).await?)
        }
        other => panic!("{context}: no Rust adapter for operation {other}"),
    };
    a.done();
    Ok(out)
}

fn list_params(client: &Client, a: &mut Args<'_>) -> crate::jobs::ListJobs {
    let mut b = client.jobs().list();
    if let Some(state) = a.str("state") {
        b = b.state(JobState::parse(&state));
    }
    if let Some(limit) = a.u64("limit") {
        b = b.limit(limit as u32);
    }
    if let Some(cursor) = a.str("cursor") {
        b = b.cursor(cursor);
    }
    b
}

async fn list_builder(client: &Client, a: &mut Args<'_>) -> crate::Result<crate::JobPage> {
    list_params(client, a).send().await
}

// ------------------------------------------------------------------------------------------------
// errors.json

fn class_tree() -> Value {
    fixture("errors.json")["class_tree"].clone()
}

/// The canonical class of `err`.
fn class_of(err: &Error) -> &'static str {
    match err {
        Error::Api(e) => e.kind().class_name(),
        Error::JobFailed(_) => "JobFailedError",
        Error::JobCancelled(_) => "JobCancelledError",
        Error::WaitTimeout(_) => "WaitTimeoutError",
        Error::Upload(_) => "UploadError",
        Error::WebhookVerification(_) => "WebhookVerificationError",
    }
}

/// Whether `err` is an instance of `class` (the class or a descendant).
fn is_class(err: &Error, class: &str) -> bool {
    match class {
        "FrameQueryError" => true,
        "APIError" => matches!(err, Error::Api(_)),
        "APIConnectionError" => err.kind().is_some_and(ErrorKind::is_connection),
        _ => class_of(err) == class,
    }
}

fn assert_class(tree: &Value, err: &Error, class: &str, context: &str) {
    assert_eq!(class_of(err), class, "{context}: {err:?}");
    let mut ancestors = vec![class.to_owned()];
    let mut current = class.to_owned();
    while let Some(parent) = tree[&current].as_str() {
        ancestors.push(parent.to_owned());
        current = parent.to_owned();
    }
    for candidate in tree.as_object().unwrap().keys() {
        assert_eq!(
            is_class(err, candidate),
            ancestors.contains(candidate),
            "{context}: {class} vs {candidate}"
        );
    }
}

#[test]
fn error_class_tree() {
    let tree = class_tree();
    let kinds = [
        ErrorKind::InvalidRequest,
        ErrorKind::Authentication,
        ErrorKind::InsufficientCredits,
        ErrorKind::PermissionDenied,
        ErrorKind::NotFound,
        ErrorKind::ResultsUnavailable,
        ErrorKind::Conflict,
        ErrorKind::ResultsNotReady,
        ErrorKind::RateLimit,
        ErrorKind::InternalServer,
        ErrorKind::Connection,
        ErrorKind::Timeout,
        ErrorKind::Other,
    ];
    let job = Job::default();
    let mut errors: Vec<Error> = kinds
        .iter()
        .map(|k| Error::Api(ApiError::local(*k, "x")))
        .collect();
    errors.push(crate::error::JobFailedError::new(job.clone()).into());
    errors.push(crate::error::JobCancelledError::new(job.clone()).into());
    errors.push(crate::error::WaitTimeoutError::new(job, Duration::ZERO).into());
    errors.push(crate::error::UploadError::new("x", None, 0).into());
    errors.push(
        crate::error::WebhookVerificationError::new(
            crate::WebhookErrorReason::InvalidSignature,
            "x",
        )
        .into(),
    );
    let mut seen: Vec<&str> = vec!["FrameQueryError"];
    for err in &errors {
        let class = class_of(err);
        assert!(
            tree.get(class).is_some(),
            "{class} is not in the class tree"
        );
        assert_class(&tree, err, class, class);
        seen.push(class);
    }
    for class in tree.as_object().unwrap().keys() {
        assert!(
            seen.contains(&class.as_str()),
            "class {class} has no Rust equivalent"
        );
    }
}

fn api_error<'a>(err: &'a Error, context: &str) -> &'a ApiError {
    err.as_api()
        .unwrap_or_else(|| panic!("{context}: expected an API error, got {err:?}"))
}

fn assert_retry_after(e: &ApiError, expected: &Value, context: &str) {
    match expected.as_f64() {
        None => assert_eq!(e.retry_after(), None, "{context}: retry_after"),
        Some(s) => {
            let got = e
                .retry_after()
                .unwrap_or_else(|| panic!("{context}: no retry_after"));
            assert!(
                (got.as_secs_f64() - s).abs() < 1e-9,
                "{context}: retry_after {got:?} vs {s}"
            );
        }
    }
}

fn assert_code(e: &ApiError, expected: &Value, context: &str) {
    assert_eq!(
        e.code().map(crate::ErrorCode::as_str),
        expected.as_str(),
        "{context}: code"
    );
}

#[tokio::test]
async fn errors() {
    let file = fixture("errors.json");
    let tree = class_tree();
    for case in cases(&file, "cases") {
        let context = name(case);
        let script = Script::new([
            json!({ "status": case["status"], "headers": case["headers"], "body": case["body"] }),
        ]);
        let (client, _) = test_client(
            &script,
            Options {
                max_retries: Some(0),
                ..Options::key("fq_test")
            },
        );
        let err = client
            .jobs()
            .get("0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10")
            .await
            .unwrap_err();
        let e = api_error(&err, context);
        let want = &case["expected"];
        assert_class(&tree, &err, want["class"].as_str().unwrap(), context);
        assert_eq!(
            e.status().map(u64::from),
            want["status"].as_u64(),
            "{context}: status"
        );
        assert_code(e, &want["code"], context);
        assert_eq!(
            e.message(),
            want["message"].as_str().unwrap(),
            "{context}: message"
        );
        assert_eq!(e.doc_url(), want["doc_url"].as_str(), "{context}: doc_url");
        assert_eq!(e.param(), want["param"].as_str(), "{context}: param");
        assert_eq!(
            e.request_id(),
            want["request_id"].as_str(),
            "{context}: request_id"
        );
        assert_retry_after(e, &want["retry_after"], context);
        if let Some(extra) = want["extra"].as_object() {
            for (k, v) in extra {
                let got = match k.as_str() {
                    "reason" => json!(e.reason()),
                    "state" => json!(e.state()),
                    "stage" => json!(e.stage()),
                    "stage_status" => json!(e.stage_status()),
                    "error_code" => json!(e.error_code()),
                    "track_index" => json!(e.track_index()),
                    other => panic!("{context}: unknown extra {other}"),
                };
                assert_eq!(&got, v, "{context}: {k}");
            }
        }
        if let Some(body_has) = want["body_has"].as_object() {
            for (k, v) in body_has {
                assert_eq!(
                    e.body().and_then(|b| b.get(k)),
                    Some(v),
                    "{context}: body.{k}"
                );
            }
        }
        assert!(
            err.to_string().contains(e.message()),
            "{context}: Display lacks the message"
        );
        assert_eq!(script.count(), 1, "{context}");
    }
}

// ------------------------------------------------------------------------------------------------
// job_states.json

#[test]
fn job_states() {
    let file = fixture("job_states.json");
    for s in file["known_states"].as_array().unwrap() {
        assert!(JobState::parse(s.as_str().unwrap()).is_known(), "{s}");
    }
    let terminal: Vec<&str> = file["terminal_states"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for s in file["known_states"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
    {
        assert_eq!(
            JobState::parse(s).is_terminal(),
            terminal.contains(&s),
            "{s}"
        );
    }
    for case in cases(&file, "cases") {
        let context = name(case);
        let job: Job = serde_json::from_value(case["job"].clone()).unwrap();
        let e = &case["expected"];
        assert_eq!(job.job_id, e["job_id"].as_str().unwrap(), "{context}");
        assert_eq!(
            job.state.as_str(),
            e["state"].as_str().unwrap(),
            "{context}"
        );
        assert_eq!(
            job.state.is_known(),
            e["known_state"].as_bool().unwrap(),
            "{context}"
        );
        assert_eq!(
            job.is_terminal(),
            e["is_terminal"].as_bool().unwrap(),
            "{context}"
        );
        assert_eq!(
            job.is_complete(),
            e["is_complete"].as_bool().unwrap(),
            "{context}"
        );
        assert_eq!(job.status, e["status"].as_str().unwrap(), "{context}");
        assert_eq!(
            job.processing_mode,
            e["processing_mode"].as_str().unwrap(),
            "{context}"
        );
        let stages = json!({
            "ingest": job.stages.ingest.status, "vision": job.stages.vision.status,
            "transcript": job.stages.transcript.status,
        });
        assert_eq!(stages, e["stages"], "{context}");
        assert_eq!(
            json!(job.error.as_ref().map(|x| &x.code)),
            e["error_code"],
            "{context}"
        );
        assert_eq!(
            json!(job.error.as_ref().and_then(|x| x.stage.as_ref())),
            e["error_stage"],
            "{context}"
        );
        assert_eq!(json!(job.metadata), e["metadata"], "{context}");
        let mut links: Vec<&String> = job.links.keys().collect();
        links.sort();
        assert_eq!(json!(links), e["link_keys"], "{context}");
        if e["billing"].is_null() {
            assert!(job.billing.is_none(), "{context}");
        } else {
            assert_matches(&view(job.billing.as_ref().unwrap()), &e["billing"], context);
        }
        for key in ["duration_seconds", "estimated_completion_time_seconds"] {
            if let Some(v) = e.get(key) {
                assert_matches(&job_view(&job)[key], v, &format!("{context}.{key}"));
            }
        }
        for key in e["raw_has_keys"].as_array().into_iter().flatten() {
            assert!(
                job.extra.contains_key(key.as_str().unwrap()),
                "{context}: extra lacks {key}"
            );
        }
    }
}

// ------------------------------------------------------------------------------------------------
// pagination.json

fn page_responses(pages: &[Value]) -> Vec<Value> {
    pages
        .iter()
        .map(|p| json!({ "status": 200, "headers": p["headers"], "body": p["body"] }))
        .collect()
}

#[tokio::test]
async fn pagination() {
    let file = fixture("pagination.json");
    for case in cases(&file, "cases") {
        let context = name(case);
        let pages = case["pages"].as_array().unwrap();

        // Auto-paging stream.
        let script = Script::new(page_responses(pages));
        let (client, _) = test_client(&script, Options::key("fq_test"));
        let mut a = Args::new(&case["params"], context);
        let mut stream = list_params(&client, &mut a).into_stream();
        a.done();
        let mut ids = Vec::new();
        while let Some(job) = stream.next().await {
            ids.push(job.unwrap().job_id);
        }
        assert_eq!(json!(ids), case["expected_job_ids"], "{context}");
        assert_eq!(
            script.count() as u64,
            case["expected_requests"].as_u64().unwrap(),
            "{context}"
        );
        for (request, page) in script.requests().iter().zip(pages) {
            assert_eq!(request.method, "GET", "{context}");
            assert!(request.path().ends_with("/jobs"), "{context}");
            assert_eq!(
                Value::Object(request.query()),
                page["expected_query"],
                "{context}"
            );
        }

        // First page, then manual paging.
        let script = Script::new(page_responses(pages));
        let (client, _) = test_client(&script, Options::key("fq_test"));
        let mut a = Args::new(&case["params"], context);
        let first = list_builder(&client, &mut a).await.unwrap();
        a.done();
        let e = &case["expected_first_page"];
        assert_eq!(script.count(), 1, "{context}");
        let first_ids: Vec<&String> = first.data.iter().map(|j| &j.job_id).collect();
        assert_eq!(json!(first_ids), e["job_ids"], "{context}");
        assert_matches(
            &page_view(&first),
            &json!({
                "has_more": e["has_more"], "next_cursor": e["next_cursor"], "request_id": e["request_id"],
            }),
            context,
        );
        let mut walked = Vec::new();
        let mut page = Some(first);
        while let Some(p) = page {
            walked.extend(p.data.iter().map(|j| j.job_id.clone()));
            page = p.next_page().await.unwrap();
        }
        assert_eq!(json!(walked), case["expected_job_ids"], "{context}");
    }
}

// ------------------------------------------------------------------------------------------------
// polling.json

#[tokio::test]
async fn polling() {
    let file = fixture("polling.json");
    let job_id = file["job_id"].as_str().unwrap();
    for case in cases(&file, "cases") {
        let context = name(case);
        let responses: Vec<Value> = case["polls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| {
                if p["status"].is_u64() {
                    p.clone()
                } else {
                    super::harness::ok(p.clone())
                }
            })
            .collect();
        let script = Script::new(responses);
        let (client, clock) = test_client(&script, Options::key("fq_test"));
        let progress = Arc::new(Mutex::new(0_usize));
        let counter = Arc::clone(&progress);
        let mut b = client
            .jobs()
            .wait(job_id)
            .on_progress(move |_| *counter.lock().unwrap() += 1);
        let mut a = Args::new(&case["options"], context);
        if let Some(t) = a.f64("timeout") {
            b = b.timeout(Duration::from_secs_f64(t));
        }
        if let Some(p) = a.f64("poll_interval") {
            b = b.poll_interval(Duration::from_secs_f64(p));
        }
        a.done();
        let result = b.await;

        let e = &case["expected"];
        assert_eq!(
            script.count() as u64,
            e["polls"].as_u64().unwrap(),
            "{context}"
        );
        for request in script.requests() {
            assert_eq!(request.method, "GET", "{context}");
            assert!(
                request.path().ends_with(&format!("/jobs/{job_id}")),
                "{context}"
            );
            assert_eq!(
                Value::Object(request.query()),
                json!({ "include": "none" }),
                "{context}"
            );
        }
        let sleeps: Vec<f64> = clock.sleeps().iter().map(Duration::as_secs_f64).collect();
        let want: Vec<f64> = e["sleeps"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_f64)
            .collect();
        assert_eq!(
            sleeps.len(),
            want.len(),
            "{context}: sleeps {sleeps:?} vs {want:?}"
        );
        for (got, want) in sleeps.iter().zip(&want) {
            assert!((got - want).abs() < 1e-9, "{context}: sleeps {sleeps:?}");
        }
        assert_eq!(
            *progress.lock().unwrap() as u64,
            e["progress_calls"].as_u64().unwrap(),
            "{context}"
        );
        if e["result"] == json!("returned") {
            let job = result.unwrap_or_else(|err| panic!("{context}: {err:?}"));
            assert_eq!(
                job.state.as_str(),
                e["final_state"].as_str().unwrap(),
                "{context}"
            );
        } else {
            let err = result.unwrap_err();
            assert_class(
                &class_tree(),
                &err,
                e["result"]["error_class"].as_str().unwrap(),
                context,
            );
            if let Some(last) = e["result"]["last_state"].as_str() {
                let Error::WaitTimeout(wt) = &err else {
                    panic!("{context}: {err:?}")
                };
                assert_eq!(wt.job().state.as_str(), last, "{context}");
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------
// pricing_estimate.json

#[tokio::test]
async fn pricing() {
    let file = fixture("pricing_estimate.json");
    let p = &file["pricing"];
    let script = Script::new([json!({ "status": 200, "headers": {}, "body": p["response"] })]);
    let (client, _) = test_client(&script, Options::default()); // no API key at all
    let pricing = client.pricing().get().await.unwrap();
    let request = &script.requests()[0];
    assert_eq!(p["auth"], json!(false));
    assert!(request.header("authorization").is_none());
    assert!(request.path().ends_with("/pricing"));
    assert_matches(
        &with_request_id(view(&pricing), pricing.request_id.as_ref()),
        &p["expected"],
        "pricing",
    );

    for case in cases(&file, "estimates") {
        let context = name(case);
        let script =
            Script::new([json!({ "status": 200, "headers": {}, "body": case["response"] })]);
        let (client, _) = test_client(&script, Options::key("fq_should_not_be_sent"));
        let out = call(&client, "pricing.estimate", &case["args"], context)
            .await
            .unwrap();
        let request = &script.requests()[0];
        assert!(request.path().ends_with("/pricing/estimate"), "{context}");
        assert_eq!(
            Value::Object(request.query()),
            case["expected_query"],
            "{context}"
        );
        assert!(request.header("authorization").is_none(), "{context}");
        assert_matches(&result_view(out), &case["expected"], context);
    }
    for case in cases(&file, "errors") {
        let context = name(case);
        let script = Script::new([
            json!({ "status": case["status"], "headers": {}, "body": case["response"] }),
        ]);
        let (client, _) = test_client(&script, Options::default());
        let Err(err) = call(&client, "pricing.estimate", &case["args"], context).await else {
            panic!("{context}: expected an error")
        };
        assert_eq!(
            Value::Object(script.requests()[0].query()),
            case["expected_query"],
            "{context}"
        );
        assert_class(
            &class_tree(),
            &err,
            case["expected"]["error_class"].as_str().unwrap(),
            context,
        );
        assert_eq!(
            api_error(&err, context).param(),
            case["expected"]["param"].as_str(),
            "{context}"
        );
    }
}

// ------------------------------------------------------------------------------------------------
// requests.json

fn is_uuid4(s: &str) -> bool {
    let b = s.as_bytes();
    s.len() == 36
        && [8, 13, 18, 23].iter().all(|&i| b[i] == b'-')
        && b[14] == b'4'
        && matches!(b[19], b'8' | b'9' | b'a' | b'b')
        && s.chars()
            .filter(|c| *c != '-')
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

#[tokio::test]
async fn requests() {
    let file = fixture("requests.json");
    let api_key = file["api_key"].as_str().unwrap();
    let base_url = file["base_url"].as_str().unwrap();
    let base_path = base_url
        .split_once("://")
        .unwrap()
        .1
        .split_once('/')
        .unwrap()
        .1;
    for case in cases(&file, "cases") {
        let context = name(case);
        let script = Script::new([case["response"].clone()]);
        let options = Options {
            base_url: Some(base_url.to_owned()),
            ..Options::key(api_key)
        };
        let (client, _) = test_client(&script, options);
        let op = case["operation"].as_str().unwrap();
        let out = call(&client, op, &case["args"], context)
            .await
            .unwrap_or_else(|e| panic!("{context}: {e:?}"));
        assert_eq!(script.count(), 1, "{context}");
        let r = &script.requests()[0];
        let spec = &case["request"];
        assert_eq!(r.method, spec["method"].as_str().unwrap(), "{context}");
        assert_eq!(
            r.path(),
            format!("/{base_path}{}", spec["path"].as_str().unwrap()),
            "{context}"
        );
        assert_eq!(Value::Object(r.query()), spec["query"], "{context}");
        let mut body: Value = if r.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&r.body).unwrap()
        };
        let body_key = body
            .as_object_mut()
            .and_then(|m| m.remove("idempotencyKey"));
        assert_eq!(body, spec["body"], "{context}: body");
        if spec["auth"] == json!(true) {
            assert_eq!(
                r.header("authorization"),
                Some(format!("Bearer {api_key}").as_str()),
                "{context}"
            );
        } else {
            assert!(r.header("authorization").is_none(), "{context}");
        }
        let header = r.header("idempotency-key").map(str::to_owned);
        match spec["idempotency"].as_str().unwrap() {
            "auto" => {
                let h = header.unwrap_or_default();
                assert!(is_uuid4(&h), "{context}: {h}");
                assert_eq!(body_key, Some(json!(h)), "{context}");
            }
            "explicit" => {
                assert_eq!(
                    header.as_deref(),
                    spec["idempotency_key"].as_str(),
                    "{context}"
                );
                assert_eq!(
                    body_key.as_ref(),
                    Some(&spec["idempotency_key"]),
                    "{context}"
                );
            }
            _ => assert!(header.is_none() && body_key.is_none(), "{context}"),
        }
        assert!(
            r.header("user-agent")
                .unwrap()
                .starts_with("framequery-rust/"),
            "{context}"
        );
        assert_matches(&result_view(out), &case["expected_result"], context);
    }
}

// ------------------------------------------------------------------------------------------------
// retry.json

#[test]
fn retry_defaults() {
    let d = &fixture("retry.json")["defaults"];
    assert_eq!(
        d["max_retries"].as_u64(),
        Some(u64::from(DEFAULT_MAX_RETRIES))
    );
    assert_eq!(d["initial_backoff_seconds"].as_f64(), Some(INITIAL_BACKOFF));
    assert_eq!(d["max_backoff_seconds"].as_f64(), Some(MAX_BACKOFF));
    assert_eq!(d["jitter"].as_f64(), Some(BACKOFF_JITTER));
    assert_eq!(
        d["max_retry_after_seconds"].as_f64(),
        Some(MAX_RETRY_AFTER.as_secs_f64())
    );
}

fn resolve(value: &Value, bodies: &Value) -> Value {
    match value {
        Value::String(s) if s.starts_with('$') => bodies[&s[1..]].clone(),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), resolve(v, bodies)))
                .collect(),
        ),
        other => other.clone(),
    }
}

#[tokio::test]
async fn retry() {
    let file = fixture("retry.json");
    for case in cases(&file, "cases") {
        let context = name(case);
        let responses: Vec<Value> = case["responses"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| resolve(r, &file["bodies"]))
            .collect();
        let script = Script::new(responses);
        let mut options = Options::key("fq_test");
        if case.get("client").is_some() {
            let mut a = Args::new(&case["client"], context);
            options.max_retries = a.u64("max_retries").map(|n| n as u32);
            a.done();
        }
        let (client, clock) = test_client(&script, options);
        let result = call(
            &client,
            case["operation"].as_str().unwrap(),
            &case["args"],
            context,
        )
        .await;

        let e = &case["expected"];
        assert_eq!(
            script.count() as u64,
            e["attempts"].as_u64().unwrap(),
            "{context}"
        );
        let sleeps = clock.sleeps();
        let delays = e["delays"].as_array().unwrap();
        assert_eq!(sleeps.len(), delays.len(), "{context}: {sleeps:?}");
        for (slept, window) in sleeps.iter().zip(delays) {
            let s = slept.as_secs_f64();
            if let Some(exact) = window["exact"].as_f64() {
                assert!((s - exact).abs() < 1e-9, "{context}: {s} vs {exact}");
            } else {
                let (lo, hi) = (
                    window["min"].as_f64().unwrap(),
                    window["max"].as_f64().unwrap(),
                );
                assert!(
                    s >= lo - 1e-9 && s <= hi + 1e-9,
                    "{context}: {s} not in [{lo}, {hi}]"
                );
            }
        }
        if e["result"] == json!("ok") {
            assert!(result.is_ok(), "{context}: {:?}", result.err());
        } else {
            let Err(err) = result else {
                panic!("{context}: expected an error")
            };
            assert_class(
                &class_tree(),
                &err,
                e["result"]["error_class"].as_str().unwrap(),
                context,
            );
            let api = api_error(&err, context);
            assert_code(api, &e["result"]["code"], context);
            if let Some(ra) = e["result"].get("retry_after") {
                assert_retry_after(api, ra, context);
            }
        }
        if e["same_idempotency_key"] == json!(true) {
            let requests = script.requests();
            let first = requests[0]
                .header("idempotency-key")
                .expect("idempotency key")
                .to_owned();
            for r in &requests {
                assert_eq!(
                    r.header("idempotency-key"),
                    Some(first.as_str()),
                    "{context}"
                );
                let body: Value = serde_json::from_slice(&r.body).unwrap();
                assert_eq!(body["idempotencyKey"], json!(first), "{context}");
            }
            if let Some(key) = e["idempotency_key"].as_str() {
                assert_eq!(first, key, "{context}");
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------
// transcript_parsing.json

#[test]
fn transcript_parsing() {
    let file = fixture("transcript_parsing.json");
    for case in cases(&file, "transcripts") {
        let context = name(case);
        let transcript: Transcript = serde_json::from_value(case["data"].clone()).unwrap();
        assert_matches(&view(&transcript), &case["expected"], context);
    }
    for case in cases(&file, "scenes") {
        let context = name(case);
        let scenes: Vec<Scene> = serde_json::from_value(case["data"]["scenes"].clone()).unwrap();
        assert_matches(&view(&scenes), &case["expected"], context);
        // The same through the lenient object parser.
        let again: Vec<Scene> = case["data"]["scenes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| Scene::parse(Obj::new(s.clone())))
            .collect();
        assert_eq!(again, scenes, "{context}");
    }
}

// ------------------------------------------------------------------------------------------------
// uploads.json

fn source_bytes(n: usize) -> Vec<u8> {
    (0..n).map(|i| (i % 251) as u8).collect()
}

/// A non-seekable reader that returns at most `max` bytes per read.
struct ShortReader {
    data: Vec<u8>,
    pos: usize,
    max: usize,
}

impl tokio::io::AsyncRead for ShortReader {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let n = buf
            .remaining()
            .min(self.max)
            .min(self.data.len() - self.pos);
        let start = self.pos;
        buf.put_slice(&self.data[start..start + n]);
        self.pos += n;
        std::task::Poll::Ready(Ok(()))
    }
}

#[tokio::test]
async fn uploads() {
    let file = fixture("uploads.json");
    let dir = tempfile::tempdir().unwrap();
    let session_url = file["session_url"].as_str().unwrap();
    for case in cases(&file, "cases") {
        let seekable = case["source"] == json!("seekable");
        let kinds: &[&str] = if seekable {
            &["bytes", "path"]
        } else {
            &["reader_97", "reader_333"]
        };
        for kind in kinds {
            let context = format!("{}/{kind}", name(case));
            let context = context.as_str();
            let size = case["file_size"].as_u64().unwrap() as usize;
            let data = source_bytes(size);
            let mut target = file["target"].clone();
            if let Some(o) = case["target_override"].as_object() {
                for (k, v) in o {
                    target[k] = v.clone();
                }
            }
            let source = match *kind {
                "bytes" => UploadSource::bytes(data.clone()),
                "path" => {
                    let path = dir.path().join(format!("{}.mp4", name(case)));
                    std::fs::write(&path, &data).unwrap();
                    UploadSource::path(path)
                }
                other => {
                    let max = if other == "reader_97" { 97 } else { 333 };
                    UploadSource::reader(
                        ShortReader {
                            data: data.clone(),
                            pos: 0,
                            max,
                        },
                        None,
                    )
                }
            };
            let mut opened = source.open(None).await.unwrap();
            assert_eq!(opened.seekable(), seekable, "{context}");

            let script = Script::new(case["responses"].as_array().unwrap().clone());
            // The API key and default headers must never reach storage.
            let options = Options {
                default_headers: vec![
                    ("Authorization".into(), "Bearer leak".into()),
                    ("X-API-Key".into(), "leak".into()),
                ],
                ..Options::key("fq_leak")
            };
            let (client, clock) = test_client(&script, options);
            let progress: Arc<Mutex<Vec<(u64, Option<u64>)>>> = Arc::default();
            let sink = Arc::clone(&progress);
            let progress_fn: crate::ProgressFn =
                Arc::new(move |sent, total| sink.lock().unwrap().push((sent, total)));
            let headers: std::collections::HashMap<String, String> =
                serde_json::from_value(target["uploadHeaders"].clone()).unwrap();
            let result = client
                .upload(
                    target["uploadUrl"].as_str().unwrap(),
                    target["resumableUploadUrl"].as_str(),
                    &headers,
                    &mut opened,
                    case["chunk_size"].as_u64().unwrap(),
                    case["threshold"].as_u64().unwrap(),
                    Some(&progress_fn),
                )
                .await;

            let expected = case["expected_requests"].as_array().unwrap();
            let requests = script.requests();
            assert_eq!(requests.len(), expected.len(), "{context}: {requests:#?}");
            for (i, (r, spec)) in requests.iter().zip(expected).enumerate() {
                assert_eq!(r.method, spec["method"].as_str().unwrap(), "{context} #{i}");
                assert_eq!(r.url, spec["url"].as_str().unwrap(), "{context} #{i}");
                for (header, value) in spec["headers"].as_object().unwrap() {
                    assert_eq!(r.header(header), value.as_str(), "{context} #{i}: {header}");
                }
                let bounds = spec["body"].as_array().unwrap();
                let (start, end) = (
                    bounds[0].as_u64().unwrap() as usize,
                    bounds[1].as_u64().unwrap() as usize,
                );
                assert_eq!(r.body, data[start..end], "{context} #{i}: body");
                for header in file["absent_headers"].as_array().unwrap() {
                    assert!(
                        r.header(header.as_str().unwrap()).is_none(),
                        "{context} #{i}: carries {header}"
                    );
                }
                if r.url == session_url {
                    for header in file["session_absent_headers"].as_array().unwrap() {
                        assert!(
                            r.header(header.as_str().unwrap()).is_none(),
                            "{context} #{i}: carries {header}"
                        );
                    }
                }
                assert!(
                    r.header("user-agent")
                        .unwrap()
                        .starts_with("framequery-rust/"),
                    "{context} #{i}"
                );
            }
            let e = &case["expected"];
            let sleeps = clock.sleeps();
            let windows = e["sleeps"].as_array().unwrap();
            assert_eq!(sleeps.len(), windows.len(), "{context}: {sleeps:?}");
            for (slept, w) in sleeps.iter().zip(windows) {
                let s = slept.as_secs_f64();
                assert!(
                    s >= w["min"].as_f64().unwrap() - 1e-9
                        && s <= w["max"].as_f64().unwrap() + 1e-9,
                    "{context}"
                );
            }
            let want: Vec<(u64, Option<u64>)> = e["progress"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| (p[0].as_u64().unwrap(), p[1].as_u64()))
                .collect();
            assert_eq!(*progress.lock().unwrap(), want, "{context}: progress");
            if e["result"] == json!("ok") {
                assert!(result.is_ok(), "{context}: {:?}", result.err());
            } else {
                let err = result.unwrap_err();
                assert_class(
                    &class_tree(),
                    &err,
                    e["result"]["error_class"].as_str().unwrap(),
                    context,
                );
                let Error::Upload(upload) = &err else {
                    panic!("{context}: {err:?}")
                };
                assert_eq!(
                    upload.status().map(u64::from),
                    e["result"]["status"].as_u64(),
                    "{context}"
                );
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------
// webhooks.json

type Verify<'a> = Box<dyn Fn() -> crate::Result<()> + 'a>;
type Unwrap<'a> = Box<dyn Fn() -> crate::Result<crate::WebhookEvent> + 'a>;

#[test]
fn webhooks() {
    let file = fixture("webhooks.json");
    assert_eq!(
        file["tolerance_seconds"].as_u64(),
        Some(webhooks::DEFAULT_TOLERANCE.as_secs())
    );
    for case in cases(&file, "cases") {
        let options = VerifyOptions {
            now: Some(UNIX_EPOCH + Duration::from_secs(case["now"].as_u64().unwrap())),
            ..VerifyOptions::default()
        };
        let payload = case["payload"].as_str().unwrap().as_bytes();
        let secret = case["secret"].as_str().unwrap();
        // Keep the fixture's header casing.
        let pairs: Vec<(String, String)> = case["headers"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
            .collect();
        let header_map: reqwest::header::HeaderMap = pairs
            .iter()
            .map(|(k, v)| {
                (
                    k.parse::<reqwest::header::HeaderName>().unwrap(),
                    v.parse().unwrap(),
                )
            })
            .collect();
        let script = Script::new([]);
        let (client, _) = test_client(
            &script,
            Options {
                webhook_secret: Some(secret.to_owned()),
                ..Options::default()
            },
        );
        let ways: Vec<(&str, Verify<'_>, Unwrap<'_>)> = vec![
            (
                "function+pairs",
                Box::new(|| webhooks::verify_with(payload, &pairs, secret, &options)),
                Box::new(|| webhooks::unwrap_with(payload, &pairs, secret, &options)),
            ),
            (
                "function+header_map",
                Box::new(|| webhooks::verify_with(payload, &header_map, secret, &options)),
                Box::new(|| webhooks::unwrap_with(payload, &header_map, secret, &options)),
            ),
            (
                "client",
                Box::new(|| client.webhooks().verify_with(payload, &pairs, &options)),
                Box::new(|| client.webhooks().unwrap_with(payload, &pairs, &options)),
            ),
        ];
        let e = &case["expected"];
        for (way, verify, unwrap) in ways {
            let context = format!("{}/{way}", name(case));
            if e["valid"] == json!(true) {
                verify().unwrap_or_else(|err| panic!("{context}: {err:?}"));
                let event = unwrap().unwrap_or_else(|err| panic!("{context}: {err:?}"));
                assert_eq!(event.r#type, e["event_type"].as_str().unwrap(), "{context}");
                assert_eq!(event.id, e["event_id"].as_str().unwrap(), "{context}");
                assert_eq!(
                    event.data.job_id,
                    e["job_id"].as_str().unwrap(),
                    "{context}"
                );
            } else {
                for err in [verify().unwrap_err(), unwrap().unwrap_err()] {
                    assert_class(&class_tree(), &err, "WebhookVerificationError", &context);
                    let Error::WebhookVerification(we) = &err else {
                        unreachable!()
                    };
                    assert_eq!(
                        we.reason().as_str(),
                        e["reason"].as_str().unwrap(),
                        "{context}"
                    );
                }
            }
        }
    }
}
