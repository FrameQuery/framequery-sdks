# frozen_string_literal: true

require_relative "test_helper"
require "socket"

class ClientTest < Minitest::Test
  include TestSupport::Assertions

  JOB_ID = "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10"

  def job(state, extra = {})
    {
      "jobId" => JOB_ID, "state" => state, "status" => "X", "processingMode" => "all",
      "format" => { "tier" => "standard" }, "metadata" => {},
      "stages" => { "ingest" => { "status" => "completed" }, "vision" => { "status" => "completed" },
                    "transcript" => { "status" => "completed" } }
    }.merge(extra)
  end

  def ok(data)
    TestSupport.ok(data)
  end

  def test_missing_api_key_raises_before_any_request
    script = TestSupport::Script.new([])
    client = new_client(script)
    err = assert_raises(FrameQuery::AuthenticationError) { client.jobs.get(JOB_ID) }
    assert_includes err.message, "FRAMEQUERY_API_KEY"
    assert_nil err.status
    assert_empty script.requests
  end

  def test_keyless_endpoints_never_send_a_key
    script = TestSupport::Script.new([ok({ "standard" => ["mp4"] })])
    client = new_client(script, api_key: "fq_x",
                                default_headers: { "Authorization" => "Bearer leak", "X-API-Key" => "leak",
                                                   "X-Trace" => "t1" })
    client.formats.list
    request = script.requests[0]
    assert_nil request.header("Authorization")
    assert_nil request.header("X-API-Key")
    assert_equal "t1", request.header("X-Trace")
  end

  def test_user_agent_and_version
    assert_equal "0.2.0", FrameQuery::VERSION
    assert_match(%r{\Aframequery-ruby/0\.2\.0 \(ruby \d+\.\d+\.\d+; .+\)\z}, FrameQuery::USER_AGENT)
  end

  def test_inspect_redacts_the_api_key
    client = FrameQuery::Client.new(api_key: "fq_live_supersecret")
    refute_includes client.inspect, "supersecret"
  end

  def process_script(final)
    TestSupport::Script.new([
                              ok(job("queued")), ok(job("processing")), ok(final),
                              ok({ "jobId" => JOB_ID, "language" => "en", "speakers" => [], "text" => "hi",
                                   "segments" => [] }),
                              ok({ "jobId" => JOB_ID, "scenes" => [{ "index" => 0, "startTime" => 0, "endTime" => 1.5 }] })
                            ])
  end

  def test_process_url_creates_waits_and_fetches_results
    script = process_script(job("completed"))
    client = new_client(script, api_key: "fq_x")
    polls = 0
    result = client.process("HTTPS://cdn.example.com/a.mp4", processing_mode: "all", metadata: { "k" => "v" }) do
      polls += 1
    end
    assert_equal "completed", result.job.state
    assert_equal "hi", result.transcript.text
    assert_in_delta 1.5, result.scenes[0].end_time
    assert_equal 2, polls
    body = JSON.parse(script.requests[0].body)
    assert_equal "HTTPS://cdn.example.com/a.mp4", body["url"]
    assert_equal "all", body["processingMode"]
    assert_equal({ "k" => "v" }, body["metadata"])
    assert_equal({ "include" => "none" }, script.requests[1].query)
  end

  def test_process_skipped_stage_gives_nil
    final = job("completed", "stages" => { "ingest" => { "status" => "completed" },
                                           "vision" => { "status" => "skipped" },
                                           "transcript" => { "status" => "completed" } })
    script = process_script(final)
    client = new_client(script, api_key: "fq_x")
    result = client.process("https://cdn.example.com/a.mp3")
    assert_nil result.scenes
    refute_nil result.transcript
    assert_equal 4, script.requests.size
  end

  def test_process_terminal_failures
    failed = job("failed", "error" => { "code" => "VISION_FAILED", "message" => "m", "stage" => "vision" })
    [[failed, "VISION_FAILED", "vision"], [job("expired"), "EXPIRED", nil]].each do |final, code, stage|
      client = new_client(TestSupport::Script.new([ok(job("queued")), ok(final)]), api_key: "fq_x")
      err = assert_raises(FrameQuery::JobFailedError) { client.process("https://cdn.example.com/a.mp4") }
      assert_equal code, err.code
      if stage.nil?
        assert_nil err.stage
      else
        assert_equal stage, err.stage
      end
      assert_includes err.message, JOB_ID
      refute_kind_of FrameQuery::APIError, err
    end
    client = new_client(TestSupport::Script.new([ok(job("queued")), ok(job("cancelled"))]), api_key: "fq_x")
    err = assert_raises(FrameQuery::JobCancelledError) { client.process("https://cdn.example.com/a.mp4") }
    assert_equal "cancelled", err.job.state
  end

  def create_response(extra = {})
    ok(job("awaiting_upload", {
      "uploadUrl" => "https://storage.example/put?sig=1", "uploadMethod" => "PUT",
      "uploadHeaders" => { "Content-Type" => "application/octet-stream", "x-goog-if-generation-match" => "0" }
    }.merge(extra)))
  end

  def test_create_uploads_a_string_io_with_the_signed_headers_only
    data = (0...1000).map { |i| i % 251 }.pack("C*")
    script = TestSupport::Script.new([create_response, { "status" => 200, "headers" => {} }])
    client = new_client(script, api_key: "fq_x")
    progress = []
    created = client.jobs.create(StringIO.new(data)) { |sent, total| progress << [sent, total] }
    assert_equal "awaiting_upload", created.state
    refute_nil created.upload
    assert_equal "PUT", created.upload.method
    body = JSON.parse(script.requests[0].body)
    assert_equal "upload.bin", body["fileName"]
    assert_equal 1000, body["fileSizeBytes"]
    assert_equal script.requests[0].header("Idempotency-Key"), body["idempotencyKey"]
    put = script.requests[1]
    assert_equal ["PUT", "https://storage.example/put?sig=1"], [put.method, put.url]
    assert_equal data, put.body
    assert_nil put.header("Authorization")
    assert_equal "0", put.header("x-goog-if-generation-match")
    assert_equal [[1000, 1000]], progress
  end

  def test_replayed_create_with_expired_urls_reads_the_job
    %w[completed failed awaiting_upload expired].each do |state|
      replay = ok(job("awaiting_upload", { "expiresInSeconds" => 0, "maxUploadBytes" => 1000 }))
      script = TestSupport::Script.new([replay, ok(job(state))])
      client = new_client(script, api_key: "fq_x")
      if %w[awaiting_upload expired].include?(state)
        err = assert_raises(FrameQuery::UploadError) { client.jobs.create(StringIO.new("x"), idempotency_key: "k") }
        assert_includes err.message, "new idempotency key"
      else
        assert_equal state, client.jobs.create(StringIO.new("x"), idempotency_key: "k").state
      end
      assert_equal %w[POST GET], script.requests.map(&:method)
    end
  end

  def test_create_from_a_path_uploads_audio_tracks_first
    Dir.mktmpdir do |dir|
      path = File.join(dir, "A003_C008.mov")
      File.binwrite(path, "\x07".b * 300)
      script = TestSupport::Script.new([
                                         create_response(
                                           "audioTrackUploadUrls" => [{ "index" => 0, "uploadUrl" => "https://storage.example/track0" }],
                                           "audioUploadHeaders" => { "Content-Type" => "audio/wav" }
                                         ),
                                         { "status" => 200, "headers" => {} },
                                         { "status" => 200, "headers" => {} }
                                       ])
      client = new_client(script, api_key: "fq_x")
      track = FrameQuery::AudioTrack.new(file: StringIO.new("lav"), label: "Host")
      client.jobs.create(path, audio_tracks: [track])
      body = JSON.parse(script.requests[0].body)
      assert_equal "A003_C008.mov", body["fileName"]
      assert_equal [{ "fileName" => "upload.bin", "label" => "Host" }], body["audioTracks"]
      assert_equal "https://storage.example/track0", script.requests[1].url
      assert_equal "lav", script.requests[1].body
      assert_equal "audio/wav", script.requests[1].header("Content-Type")
      assert_equal 300, script.requests[2].body.bytesize
    end
  end

  def test_list_stops_when_has_more_is_false_even_with_a_cursor
    script = TestSupport::Script.new([{ "status" => 200, "body" => { "data" => [{ "jobId" => "a" }],
                                                                     "hasMore" => false, "nextCursor" => "a" } }])
    client = new_client(script, api_key: "fq_x")
    assert_equal ["a"], client.jobs.list.auto_paging_each.map(&:job_id)
    assert_equal 1, script.requests.size
  end

  def test_transcript_rejects_unknown_formats_before_any_request
    script = TestSupport::Script.new([])
    client = new_client(script, api_key: "fq_x")
    assert_raises(ArgumentError) { client.jobs.transcript(JOB_ID, format: "docx") }
    assert_empty script.requests
  end

  def test_retry_after_accepts_http_dates
    now = Time.utc(1994, 11, 6, 8, 49, 7)
    assert_in_delta 30.0, FrameQuery::Errors.parse_retry_after("Sun, 06 Nov 1994 08:49:37 GMT", now: now)
    assert_in_delta 1.5, FrameQuery::Errors.parse_retry_after("1.5", now: now)
    assert_nil FrameQuery::Errors.parse_retry_after("soon", now: now)
    assert_nil FrameQuery::Errors.parse_retry_after("-1", now: now)
  end

  def test_models_are_lenient_and_keep_the_raw_json
    raw = { "jobId" => 5, "state" => "uploading", "metadata" => { "a" => 1, "b" => "x" },
            "durationSeconds" => "long", "billing" => { "tier" => "raw", "currency" => "USD", "chargedCents" => 7.0 },
            "someFutureField" => [1] }
    job = FrameQuery::Job.new(raw)
    assert_equal "", job.job_id
    assert_equal "awaiting_upload", job.state
    assert_equal({ "b" => "x" }, job.metadata)
    assert_nil job.duration_seconds
    assert_equal 7, job.billing.charged_cents
    assert_equal [1], job["someFutureField"]
    assert_same raw, job.to_h
    assert_equal "", job.stages.vision.status
  end

  def test_webhooks_accept_rack_env_headers
    fixture = TestSupport.load("webhooks.json")["cases"].first
    env = {
      "HTTP_WEBHOOK_ID" => fixture["headers"]["webhook-id"],
      "HTTP_WEBHOOK_TIMESTAMP" => fixture["headers"]["webhook-timestamp"],
      "HTTP_WEBHOOK_SIGNATURE" => fixture["headers"]["webhook-signature"],
      "rack.input" => StringIO.new
    }
    event = FrameQuery::Webhooks.unwrap(fixture["payload"], env, fixture["secret"], now: fixture["now"])
    assert_equal fixture["expected"]["event_id"], event.id
  end

  def test_webhook_secret_from_the_environment
    fixture = TestSupport.load("webhooks.json")["cases"].first
    ENV["FRAMEQUERY_WEBHOOK_SECRET"] = fixture["secret"]
    assert_nil FrameQuery::Webhooks.verify(fixture["payload"], fixture["headers"], nil, now: fixture["now"])
  ensure
    ENV.delete("FRAMEQUERY_WEBHOOK_SECRET")
  end

  def test_chunk_size_rounds_up_to_256_kib
    assert_equal 256 * 1024, FrameQuery::Uploads.round_chunk_size(1)
    assert_equal 256 * 1024, FrameQuery::Uploads.round_chunk_size(256 * 1024)
    sixteen_mib = 16 * 1024 * 1024
    assert_equal sixteen_mib + (256 * 1024), FrameQuery::Uploads.round_chunk_size(sixteen_mib + 1)
  end

  def test_empty_webhook_secret_is_invalid_but_falls_back_to_the_client_secret
    fixture = TestSupport.load("webhooks.json")["cases"].first
    err = assert_raises(FrameQuery::WebhookVerificationError) do
      FrameQuery::Webhooks.verify(fixture["payload"], fixture["headers"], "", now: fixture["now"])
    end
    assert_equal "invalid_secret", err.reason
    client = FrameQuery::Client.new(webhook_secret: fixture["secret"])
    assert_nil client.webhooks.verify(fixture["payload"], fixture["headers"], "", now: fixture["now"])
  end

  def test_net_http_transport_never_retries_on_its_own
    transport = FrameQuery::NetHTTPTransport.new
    server = TCPServer.new("127.0.0.1", 0)
    port = server.addr[1]
    accepted = 0
    thread = Thread.new do
      Thread.current.report_on_exception = false
      loop do
        sock = server.accept
        accepted += 1
        sock.close # reset before any response
      end
    end
    request = FrameQuery::HTTPRequest.new(method: "GET", url: "http://127.0.0.1:#{port}/x", headers: {}, timeout: 5)
    assert_raises(FrameQuery::TransportError) { transport.call(request) }
    assert_equal 1, accepted
  ensure
    server&.close
    thread&.kill
  end
end
