//! Test plumbing: fixtures, a scripted transport, a fake clock and fixture matching.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::client::{Client, Inner, DEFAULT_MAX_RETRIES, DEFAULT_TIMEOUT};
use crate::models::{Batch, Job};
use crate::transport::{Body, BoxFuture, Clock, Request, Response, Transport, TransportError};
use crate::JobPage;

pub(crate) fn conformance_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("conformance")
}

pub(crate) fn fixture(name: &str) -> Value {
    let text = std::fs::read_to_string(conformance_dir().join(name))
        .unwrap_or_else(|e| panic!("read {name}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("decode {name}: {e}"))
}

pub(crate) fn cases<'a>(fixture: &'a Value, key: &str) -> &'a [Value] {
    let list = fixture[key]
        .as_array()
        .unwrap_or_else(|| panic!("fixture has no {key}"));
    assert!(!list.is_empty(), "fixture {key} is empty");
    list
}

pub(crate) fn name(case: &Value) -> &str {
    case["name"].as_str().unwrap_or("?")
}

/// One recorded request.
#[derive(Debug, Clone)]
pub(crate) struct Recorded {
    pub(crate) method: String,
    pub(crate) url: String,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) body: Vec<u8>,
}

impl Recorded {
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub(crate) fn query(&self) -> Map<String, Value> {
        let Some((_, query)) = self.url.split_once('?') else {
            return Map::new();
        };
        query
            .split('&')
            .filter(|p| !p.is_empty())
            .map(|pair| {
                let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
                (decode(k), Value::String(decode(v)))
            })
            .collect()
    }

    pub(crate) fn path(&self) -> &str {
        let without_query = self.url.split('?').next().unwrap_or_default();
        let after_scheme = without_query
            .split_once("://")
            .map_or(without_query, |(_, rest)| rest);
        after_scheme.find('/').map_or("/", |i| &after_scheme[i..])
    }
}

fn decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(b) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Serves canned responses in order and records every request.
#[derive(Debug, Default)]
pub(crate) struct Script {
    responses: Mutex<VecDeque<Value>>,
    requests: Mutex<Vec<Recorded>>,
}

impl Script {
    pub(crate) fn new(responses: impl IntoIterator<Item = Value>) -> Arc<Self> {
        Arc::new(Self {
            responses: Mutex::new(responses.into_iter().collect()),
            requests: Mutex::default(),
        })
    }

    pub(crate) fn requests(&self) -> Vec<Recorded> {
        self.requests.lock().unwrap().clone()
    }

    pub(crate) fn count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
}

impl Transport for Script {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, TransportError>> {
        Box::pin(async move {
            let body = match request.body {
                Body::Empty => Vec::new(),
                Body::Bytes(bytes) => bytes,
                Body::Stream(mut stream) => {
                    let mut out = Vec::new();
                    while let Some(piece) = stream.next().await {
                        match piece {
                            Ok(piece) => out.extend_from_slice(&piece),
                            Err(e) => {
                                return Err(TransportError {
                                    timeout: false,
                                    source: Box::new(e),
                                })
                            }
                        }
                    }
                    out
                }
            };
            self.requests.lock().unwrap().push(Recorded {
                method: request.method.to_owned(),
                url: request.url.clone(),
                headers: request.headers.clone(),
                body,
            });
            let next = self.responses.lock().unwrap().pop_front();
            let Some(r) = next else {
                panic!("unexpected request: {} {}", request.method, request.url);
            };
            if r["network_error"] == json!(true) {
                return Err(TransportError {
                    timeout: false,
                    source: "connection refused".into(),
                });
            }
            if r["timeout"] == json!(true) {
                return Err(TransportError {
                    timeout: true,
                    source: "timed out".into(),
                });
            }
            let mut headers = HeaderMap::new();
            if let Some(map) = r["headers"].as_object() {
                for (k, v) in map {
                    let value = v.as_str().map_or_else(|| v.to_string(), str::to_owned);
                    headers.insert(
                        HeaderName::from_bytes(k.as_bytes()).unwrap(),
                        HeaderValue::from_str(&value).unwrap(),
                    );
                }
            }
            let body = match &r["body"] {
                Value::Null => Vec::new(),
                Value::String(s) => s.as_bytes().to_vec(),
                other => {
                    headers
                        .entry("content-type")
                        .or_insert(HeaderValue::from_static("application/json"));
                    serde_json::to_vec(other).unwrap()
                }
            };
            Ok(Response {
                status: r["status"].as_u64().unwrap() as u16,
                headers,
                body,
            })
        })
    }
}

/// Starts at a fixed instant and only advances inside `sleep`.
#[derive(Debug, Default)]
pub(crate) struct FakeClock {
    state: Mutex<(Duration, Vec<Duration>)>,
}

impl FakeClock {
    pub(crate) fn sleeps(&self) -> Vec<Duration> {
        self.state.lock().unwrap().1.clone()
    }
}

impl Clock for FakeClock {
    fn now(&self) -> Duration {
        self.state.lock().unwrap().0
    }

    fn system_time(&self) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_760_000_000) + self.now()
    }

    fn sleep(&self, duration: Duration) -> BoxFuture<'static, ()> {
        let mut state = self.state.lock().unwrap();
        state.0 += duration;
        state.1.push(duration);
        Box::pin(std::future::ready(()))
    }

    fn random(&self) -> f64 {
        crate::transport::SystemClock::new().random()
    }
}

/// Options of a test client (environment variables are never read).
#[derive(Debug, Clone, Default)]
pub(crate) struct Options {
    pub(crate) api_key: Option<String>,
    pub(crate) base_url: Option<String>,
    pub(crate) max_retries: Option<u32>,
    pub(crate) webhook_secret: Option<String>,
    pub(crate) default_headers: Vec<(String, String)>,
}

impl Options {
    pub(crate) fn key(key: &str) -> Self {
        Self {
            api_key: Some(key.to_owned()),
            ..Self::default()
        }
    }
}

/// A client whose API and upload transports are `script` and whose clock is fake.
pub(crate) fn test_client(script: &Arc<Script>, options: Options) -> (Client, Arc<FakeClock>) {
    let clock = Arc::new(FakeClock::default());
    let transport: Arc<dyn Transport> = Arc::<Script>::clone(script);
    let inner = Inner {
        api_key: options.api_key,
        base_url: options
            .base_url
            .unwrap_or_else(|| "https://api.framequery.test/v1/api".to_owned()),
        webhook_secret: options.webhook_secret,
        timeout: DEFAULT_TIMEOUT,
        max_retries: options.max_retries.unwrap_or(DEFAULT_MAX_RETRIES),
        default_headers: options.default_headers,
        transport: Arc::clone(&transport),
        upload_transport: transport,
        clock: Arc::<FakeClock>::clone(&clock),
    };
    (
        Client {
            inner: Arc::new(inner),
        },
        clock,
    )
}

pub(crate) fn ok(data: Value) -> Value {
    json!({ "status": 200, "headers": {}, "body": { "data": data, "requestId": "req_test" } })
}

// ------------------------------------------------------------------------------------------------
// Views: a model as JSON with the fixtures' snake_case keys (map fields keep their keys).

const MAP_FIELDS: [&str; 6] = [
    "metadata",
    "links",
    "uploadHeaders",
    "audioUploadHeaders",
    "rawExtensions",
    "headers",
];

fn snake(key: &str) -> String {
    let mut out = String::with_capacity(key.len() + 4);
    for c in key.chars() {
        if c.is_ascii_uppercase() {
            out.push('_');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

fn snake_keys(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(k, v)| {
                    let v = if MAP_FIELDS.contains(&k.as_str()) {
                        v
                    } else {
                        snake_keys(v)
                    };
                    (snake(&k), v)
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(snake_keys).collect()),
        other => other,
    }
}

/// The serialized model with `snake_case` keys.
pub(crate) fn view<T: Serialize>(model: &T) -> Value {
    snake_keys(serde_json::to_value(model).unwrap())
}

pub(crate) fn with_request_id(mut value: Value, request_id: Option<&String>) -> Value {
    value["request_id"] = request_id.map_or(Value::Null, |id| Value::String(id.clone()));
    value
}

/// A job view with the derived fields and the upload target regrouped under `upload`.
pub(crate) fn job_view(job: &Job) -> Value {
    let mut v = view(job);
    let obj = v.as_object_mut().unwrap();
    for key in [
        "upload_url",
        "upload_method",
        "uploadHeaders",
        "upload_headers",
        "resumable_upload_url",
        "expires_in_seconds",
        "max_upload_bytes",
        "audio_upload_url",
        "audio_track_upload_urls",
        "audioUploadHeaders",
        "audio_upload_headers",
    ] {
        obj.remove(key);
    }
    if let Some(u) = &job.upload {
        obj.insert(
            "upload".into(),
            json!({
                "url": u.url, "method": u.method, "headers": u.headers, "resumable_url": u.resumable_url,
                "expires_in_seconds": u.expires_in_seconds, "max_upload_bytes": u.max_upload_bytes,
                "audio_upload_url": u.audio_upload_url, "audio_upload_headers": u.audio_upload_headers,
            }),
        );
    }
    obj.insert("is_terminal".into(), job.is_terminal().into());
    obj.insert("is_complete".into(), job.is_complete().into());
    with_request_id(v, job.request_id.as_ref())
}

pub(crate) fn batch_view(batch: &Batch) -> Value {
    let mut v = view(batch);
    v["jobs"] = batch
        .jobs
        .iter()
        .map(|item| {
            let mut j = job_view(&item.job);
            j["index"] = item.index.into();
            j
        })
        .collect();
    with_request_id(v, batch.request_id.as_ref())
}

pub(crate) fn page_view(page: &JobPage) -> Value {
    json!({
        "data": page.data.iter().map(job_view).collect::<Vec<_>>(),
        "has_more": page.has_more,
        "next_cursor": page.next_cursor,
        "request_id": page.request_id,
    })
}

/// Asserts every (nested) field of `expected` matches `actual`; `null` also matches an absent key.
pub(crate) fn assert_matches(actual: &Value, expected: &Value, path: &str) {
    match expected {
        Value::Object(fields) => {
            let obj = actual
                .as_object()
                .unwrap_or_else(|| panic!("{path}: expected an object, got {actual}"));
            for (k, ev) in fields {
                let av = obj.get(k).unwrap_or(&Value::Null);
                assert_matches(av, ev, &format!("{path}.{k}"));
            }
        }
        Value::Array(items) => {
            let list = actual
                .as_array()
                .unwrap_or_else(|| panic!("{path}: expected a list, got {actual}"));
            assert_eq!(list.len(), items.len(), "{path}: {actual} vs {expected}");
            for (i, (a, e)) in list.iter().zip(items).enumerate() {
                assert_matches(a, e, &format!("{path}[{i}]"));
            }
        }
        Value::Number(n) => {
            let a = actual
                .as_f64()
                .unwrap_or_else(|| panic!("{path}: expected {n}, got {actual}"));
            assert!(
                (a - n.as_f64().unwrap()).abs() < 1e-9,
                "{path}: expected {n}, got {actual}"
            );
        }
        Value::Null => assert!(actual.is_null(), "{path}: expected null, got {actual}"),
        other => assert_eq!(actual, other, "{path}"),
    }
}

/// Hands out fixture arguments and panics if one is left unused.
pub(crate) struct Args<'a> {
    map: Map<String, Value>,
    used: Vec<String>,
    context: &'a str,
}

impl<'a> Args<'a> {
    pub(crate) fn new(value: &Value, context: &'a str) -> Self {
        Self {
            map: value.as_object().cloned().unwrap_or_default(),
            used: Vec::new(),
            context,
        }
    }

    pub(crate) fn take(&mut self, key: &str) -> Option<Value> {
        self.used.push(key.to_owned());
        self.map.get(key).filter(|v| !v.is_null()).cloned()
    }

    pub(crate) fn str(&mut self, key: &str) -> Option<String> {
        self.take(key).and_then(|v| v.as_str().map(str::to_owned))
    }

    pub(crate) fn f64(&mut self, key: &str) -> Option<f64> {
        self.take(key).and_then(|v| v.as_f64())
    }

    pub(crate) fn u64(&mut self, key: &str) -> Option<u64> {
        self.take(key).and_then(|v| v.as_u64())
    }

    pub(crate) fn map(&mut self, key: &str) -> Option<Vec<(String, String)>> {
        self.take(key).map(|v| {
            v.as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
                .collect()
        })
    }

    pub(crate) fn done(self) {
        for key in self.map.keys() {
            assert!(
                self.used.contains(key),
                "{}: fixture argument {key:?} is not mapped by the Rust adapter",
                self.context
            );
        }
    }
}
