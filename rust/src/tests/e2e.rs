//! End to end over real sockets: what reqwest actually puts on the wire to the API and storage.

use std::fmt::Write as _;
use std::sync::{Arc, Mutex};

use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::Client;

/// One request as received: raw header lines (names lower-cased) and the decoded body.
#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Seen {
    fn all(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
            .collect()
    }

    fn one(&self, name: &str) -> Option<&str> {
        let values = self.all(name);
        assert!(
            values.len() <= 1,
            "{} {} sent {name} {} times",
            self.method,
            self.path,
            values.len()
        );
        values.first().copied()
    }
}

async fn read_request(stream: &mut TcpStream) -> Seen {
    let mut buf = Vec::new();
    let mut byte = [0_u8; 1];
    while !buf.ends_with(b"\r\n\r\n") {
        let n = stream.read(&mut byte).await.unwrap();
        assert!(n > 0, "connection closed mid-head");
        buf.push(byte[0]);
    }
    let head = String::from_utf8(buf).unwrap();
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next().unwrap().split(' ');
    let method = request_line.next().unwrap().to_owned();
    let path = request_line.next().unwrap().to_owned();
    let headers: Vec<(String, String)> = lines
        .filter(|l| !l.is_empty())
        .map(|l| {
            let (n, v) = l.split_once(':').unwrap();
            (n.trim().to_ascii_lowercase(), v.trim().to_owned())
        })
        .collect();
    let mut seen = Seen {
        method,
        path,
        headers,
        body: Vec::new(),
    };
    if let Some(len) = seen.one("content-length") {
        let mut body = vec![0_u8; len.parse().unwrap()];
        stream.read_exact(&mut body).await.unwrap();
        seen.body = body;
    } else if seen.one("transfer-encoding") == Some("chunked") {
        loop {
            let mut size_line = Vec::new();
            while !size_line.ends_with(b"\r\n") {
                stream.read_exact(&mut byte).await.unwrap();
                size_line.push(byte[0]);
            }
            let size =
                usize::from_str_radix(std::str::from_utf8(&size_line).unwrap().trim(), 16).unwrap();
            let mut chunk = vec![0_u8; size + 2];
            stream.read_exact(&mut chunk).await.unwrap();
            if size == 0 {
                break;
            }
            seen.body.extend_from_slice(&chunk[..size]);
        }
    }
    seen
}

async fn respond(stream: &mut TcpStream, status: u16, headers: &[(&str, String)], body: &str) {
    let mut out = format!(
        "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n",
        body.len()
    );
    for (n, v) in headers {
        let _ = write!(out, "{n}: {v}\r\n");
    }
    out.push_str("\r\n");
    out.push_str(body);
    stream.write_all(out.as_bytes()).await.unwrap();
    stream.shutdown().await.unwrap();
}

#[tokio::test]
async fn create_uploads_with_exactly_the_signed_headers() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
    let log = Arc::clone(&seen);
    let server_base = base.clone();
    tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_request(&mut stream).await;
            log.lock().unwrap().push(request.clone());
            match (
                request.method.as_str(),
                request.path.split('?').next().unwrap(),
            ) {
                ("POST", "/v1/api/jobs") => {
                    let body = json!({ "data": {
                        "jobId": "j1", "state": "awaiting_upload", "status": "PENDING_UPLOAD",
                        "uploadUrl": format!("{server_base}/put?X-Goog-Signature=a"),
                        "resumableUploadUrl": format!("{server_base}/start?X-Goog-Signature=b"),
                        "uploadHeaders": { "Content-Type": "application/octet-stream",
                                           "x-goog-if-generation-match": "0",
                                           "x-goog-content-length-range": "0,21474836480" },
                    }, "requestId": "req_1" });
                    respond(
                        &mut stream,
                        200,
                        &[("content-type", "application/json".into())],
                        &body.to_string(),
                    )
                    .await;
                }
                ("POST", "/start") => {
                    respond(
                        &mut stream,
                        201,
                        &[("location", format!("{server_base}/session"))],
                        "",
                    )
                    .await;
                }
                ("PUT", "/session")
                    if request.one("content-range") == Some("bytes 0-262143/300000") =>
                {
                    respond(&mut stream, 308, &[("range", "bytes=0-262143".into())], "").await;
                }
                _ => respond(&mut stream, 200, &[], "").await,
            }
        }
    });

    let client = Client::builder()
        .api_key("fq_secret")
        .base_url(format!("{base}/v1/api"))
        .default_header("X-Trace", "t")
        .build()
        .unwrap();
    let data: Vec<u8> = (0..300_000_u32).map(|i| (i % 251) as u8).collect();
    client
        .jobs()
        .create(data.clone())
        .file_name("clip.mp4")
        .resumable_threshold(1024)
        .chunk_size(1)
        .await
        .unwrap();

    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 4, "{seen:#?}");
    let (create, start, chunk1, chunk2) = (&seen[0], &seen[1], &seen[2], &seen[3]);
    assert_eq!(create.one("authorization"), Some("Bearer fq_secret"));
    assert_eq!(create.one("x-trace"), Some("t"));
    assert!(create.one("idempotency-key").is_some());

    assert_eq!(start.method, "POST");
    assert_eq!(start.one("x-goog-resumable"), Some("start"));
    assert_eq!(start.one("x-goog-if-generation-match"), Some("0"));
    assert_eq!(start.one("content-type"), Some("application/octet-stream"));
    assert_eq!(start.one("content-length"), Some("0"));

    assert_eq!(chunk1.one("content-range"), Some("bytes 0-262143/300000"));
    assert_eq!(chunk1.one("content-length"), Some("262144"));
    assert_eq!(chunk1.body, data[..262_144]);
    assert_eq!(
        chunk2.one("content-range"),
        Some("bytes 262144-299999/300000")
    );
    assert_eq!(chunk2.body, data[262_144..]);

    for (i, r) in seen.iter().enumerate().skip(1) {
        for name in [
            "authorization",
            "x-api-key",
            "idempotency-key",
            "x-trace",
            "cookie",
        ] {
            assert!(r.one(name).is_none(), "storage request {i} carried {name}");
        }
        assert!(r.one("user-agent").unwrap().starts_with("framequery-rust/"));
        if i > 1 {
            assert!(
                r.one("content-type").is_none() && r.one("x-goog-if-generation-match").is_none(),
                "chunk {i}"
            );
        }
    }
}

#[tokio::test]
async fn small_file_is_one_put_with_a_single_content_length() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
    let log = Arc::clone(&seen);
    let server_base = base.clone();
    tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_request(&mut stream).await;
            log.lock().unwrap().push(request.clone());
            if request.method == "POST" {
                let body = json!({ "data": {
                    "jobId": "j1", "state": "awaiting_upload",
                    "uploadUrl": format!("{server_base}/put?X-Goog-Signature=a"),
                    "uploadHeaders": { "Content-Type": "application/octet-stream", "x-goog-if-generation-match": "0" },
                } });
                respond(&mut stream, 200, &[], &body.to_string()).await;
            } else {
                // The object already exists: a retried or replayed upload completes.
                respond(&mut stream, 412, &[], "").await;
            }
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("clip.mp4");
    std::fs::write(&path, vec![9_u8; 5000]).unwrap();
    let client = Client::builder()
        .api_key("fq_secret")
        .base_url(format!("{base}/v1/api"))
        .build()
        .unwrap();
    client.jobs().create(path.as_path()).await.unwrap();

    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    let put = &seen[1];
    assert_eq!(put.method, "PUT");
    assert_eq!(put.path, "/put?X-Goog-Signature=a");
    assert_eq!(put.one("content-length"), Some("5000"));
    assert_eq!(put.body, vec![9_u8; 5000]);
    assert!(put.one("authorization").is_none());
}
