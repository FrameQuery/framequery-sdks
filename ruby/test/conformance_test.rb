# frozen_string_literal: true

require_relative "test_helper"

# Runs every case of every conformance/*.json file (DESIGN.md section 14).
module Conformance
  COVERED = %w[
    errors.json job_states.json pagination.json polling.json pricing_estimate.json requests.json
    retry.json transcript_parsing.json uploads.json webhooks.json
  ].freeze

  # Positional (required) arguments per operation, in order; the rest are keyword arguments.
  POSITIONAL = {
    "jobs.get" => %w[job_id],
    "jobs.cancel" => %w[job_id],
    "jobs.transcript" => %w[job_id],
    "jobs.scenes" => %w[job_id],
    "jobs.wait" => %w[job_id],
    "jobs.create_from_url" => %w[url],
    "jobs.create_upload" => [],
    "jobs.list" => [],
    "batches.create" => %w[clips],
    "pricing.get" => [],
    "pricing.estimate" => %w[duration_seconds],
    "formats.list" => [],
    "quota.get" => [],
    "webhooks.list_deliveries" => [],
    "webhooks.send_test" => %w[url]
  }.freeze

  # Calls +operation+ ("jobs.get", ...) with the fixture's snake_case +args+. Ruby rejects unknown
  # keyword arguments, so an unmapped fixture argument fails the test.
  def self.call(client, operation, args)
    resource, method = operation.split(".")
    args = (args || {}).dup
    positional = POSITIONAL.fetch(operation).map { |name| args.delete(name) }
    kwargs = args.transform_keys(&:to_sym)
    target = client.public_send(resource)
    kwargs.empty? ? target.public_send(method, *positional) : target.public_send(method, *positional, **kwargs)
  end

  def self.catching(client, operation, args)
    call(client, operation, args)
  rescue FrameQuery::Error => e
    e
  end

  ERRORS = TestSupport.load("errors.json")
  CLASS_TREE = ERRORS["class_tree"]

  def self.ancestors(name)
    out = []
    while name
      out << name
      name = CLASS_TREE[name]
    end
    out
  end
end

class CoverageTest < Minitest::Test
  def test_every_conformance_file_is_covered
    present = Dir.glob(File.join(TestSupport::CONFORMANCE_DIR, "*.json")).map { |p| File.basename(p) }.sort
    assert_equal Conformance::COVERED.sort, present, "add a test for every new conformance file"
    Conformance::COVERED.each { |name| assert_equal 1, TestSupport.load(name)["version"], name }
  end
end

class ErrorsConformanceTest < Minitest::Test
  include TestSupport::Assertions

  def test_class_tree
    Conformance::CLASS_TREE.each do |name, parent|
      klass = FrameQuery.const_get(name)
      if parent.nil?
        assert_equal StandardError, klass.superclass, name
      else
        assert_equal FrameQuery.const_get(parent), klass.superclass, "#{name} must derive from #{parent}"
      end
    end
    assert_same FrameQuery::Error, FrameQuery::FrameQueryError
  end

  def self.check(err, expected, test)
    klass = FrameQuery.const_get(expected["class"])
    test.assert_instance_of klass, err
    %w[status code message doc_url param request_id retry_after].each do |field|
      test.assert_matches(err.public_send(field), expected[field], "error.#{field}") if expected.key?(field)
    end
    test.assert_equal err.message, err.to_s
    Conformance.ancestors(expected["class"]).each { |a| test.assert_kind_of FrameQuery.const_get(a), err }
    (expected["extra"] || {}).each { |key, value| test.assert_matches(err.public_send(key), value, "error.#{key}") }
    (expected["body_has"] || {}).each { |key, value| test.assert_equal value, err.body[key], "body.#{key}" }
  end

  Conformance::ERRORS["cases"].each do |c|
    define_method("test_#{c['name']}") do
      script = TestSupport::Script.new([{ "status" => c["status"], "headers" => c["headers"], "body" => c["body"] }])
      client = new_client(script, api_key: "fq_test", max_retries: 0)
      err = Conformance.catching(client, "jobs.get", { "job_id" => "0b5e6c1e-6f43-4a0e-9d4c-2f7f3c1b9a10" })
      assert_kind_of FrameQuery::APIError, err
      self.class.check(err, c["expected"], self)
      assert_equal 1, script.requests.size
    end
  end
end

class JobStatesConformanceTest < Minitest::Test
  include TestSupport::Assertions

  FIXTURE = TestSupport.load("job_states.json")

  def test_known_and_terminal_states
    assert_equal FIXTURE["known_states"].sort, FrameQuery::KNOWN_STATES.sort
    assert_equal FIXTURE["terminal_states"].sort, FrameQuery::TERMINAL_STATES.sort
  end

  FIXTURE["cases"].each do |c|
    define_method("test_#{c['name']}") do
      job = FrameQuery::Job.new(c["job"])
      e = c["expected"]
      assert_equal e["job_id"], job.job_id
      assert_equal e["state"], job.state
      assert_equal e["known_state"], FrameQuery::KNOWN_STATES.include?(job.state)
      assert_equal e["is_terminal"], job.terminal?
      assert_equal e["is_terminal"], job.is_terminal
      assert_equal e["is_complete"], job.complete?
      assert_equal e["status"], job.status
      assert_equal e["processing_mode"], job.processing_mode
      stages = { "ingest" => job.stages.ingest.status, "vision" => job.stages.vision.status,
                 "transcript" => job.stages.transcript.status }
      assert_equal e["stages"], stages
      assert_matches(job.error&.code, e["error_code"], "error_code")
      assert_matches(job.error&.stage, e["error_stage"], "error_stage")
      assert_equal e["metadata"], job.metadata
      assert_equal e["link_keys"], job.links.keys.sort
      if e["billing"].nil?
        assert_nil job.billing
      else
        assert_matches(job.billing, e["billing"], "billing")
      end
      %w[duration_seconds estimated_completion_time_seconds].each do |key|
        assert_matches(job.public_send(key), e[key], key) if e.key?(key)
      end
      (e["raw_has_keys"] || []).each { |key| assert job.to_h.key?(key), "to_h lacks #{key}" }
      assert_equal c["job"], job.to_h
    end
  end
end

class PaginationConformanceTest < Minitest::Test
  include TestSupport::Assertions

  FIXTURE = TestSupport.load("pagination.json")

  def responses(pages)
    pages.map { |p| { "status" => 200, "headers" => p["headers"], "body" => p["body"] } }
  end

  FIXTURE["cases"].each do |c|
    define_method("test_auto_paging_#{c['name']}") do
      script = TestSupport::Script.new(responses(c["pages"]))
      client = new_client(script, api_key: "fq_test")
      page = Conformance.call(client, "jobs.list", c["params"])
      assert_equal c["expected_job_ids"], page.auto_paging_each.map(&:job_id)
      assert_equal c["expected_requests"], script.requests.size
      script.requests.zip(c["pages"]).each do |request, spec|
        assert_equal "GET", request.method
        assert request.path.end_with?("/jobs"), request.path
        assert_equal spec["expected_query"], request.query
      end

      # The block form walks the same jobs.
      script = TestSupport::Script.new(responses(c["pages"]))
      client = new_client(script, api_key: "fq_test")
      ids = []
      client.jobs.list(**c["params"].transform_keys(&:to_sym)) { |job| ids << job.job_id }
      assert_equal c["expected_job_ids"], ids
    end

    define_method("test_first_page_#{c['name']}") do
      script = TestSupport::Script.new(responses(c["pages"]))
      client = new_client(script, api_key: "fq_test")
      page = Conformance.call(client, "jobs.list", c["params"])
      e = c["expected_first_page"]
      assert_equal e["job_ids"], page.data.map(&:job_id)
      assert_equal e["has_more"], page.has_more
      assert_matches(page.next_cursor, e["next_cursor"], "next_cursor")
      assert_equal e["request_id"], page.request_id
      assert_equal 1, script.requests.size
      assert_equal c["expected_job_ids"], page.each_page.flat_map { |p| p.data.map(&:job_id) }
    end
  end
end

class PollingConformanceTest < Minitest::Test
  include TestSupport::Assertions

  FIXTURE = TestSupport.load("polling.json")

  FIXTURE["cases"].each do |c|
    define_method("test_#{c['name']}") do
      polls = c["polls"].map { |p| p["status"].is_a?(Integer) ? p : TestSupport.ok(p) }
      script = TestSupport::Script.new(polls)
      clock = TestSupport::FakeClock.new
      client = new_client(script, clock: clock, api_key: "fq_test")
      progress = []
      options = c["options"].transform_keys(&:to_sym)
      result =
        begin
          client.jobs.wait(FIXTURE["job_id"], on_progress: ->(job) { progress << job }, **options)
        rescue FrameQuery::Error => e
          e
        end
      e = c["expected"]
      assert_equal e["polls"], script.requests.size
      script.requests.each do |request|
        assert_equal "GET", request.method
        assert request.path.end_with?("/jobs/#{FIXTURE['job_id']}"), request.path
        assert_equal({ "include" => "none" }, request.query)
      end
      assert_equal e["sleeps"].size, clock.sleeps.size, "sleeps #{clock.sleeps.inspect}"
      e["sleeps"].zip(clock.sleeps).each { |want, got| assert_in_delta want, got, 1e-9 }
      assert_equal e["progress_calls"], progress.size
      if e["result"] == "returned"
        assert_kind_of FrameQuery::Job, result
        assert_equal e["final_state"], result.state
      else
        assert_instance_of FrameQuery.const_get(e["result"]["error_class"]), result
        assert_equal e["result"]["last_state"], result.job.state if e["result"].key?("last_state")
      end
    end
  end
end

class PricingConformanceTest < Minitest::Test
  include TestSupport::Assertions

  FIXTURE = TestSupport.load("pricing_estimate.json")

  def test_pricing_get_is_keyless
    p = FIXTURE["pricing"]
    script = TestSupport::Script.new([{ "status" => 200, "headers" => {}, "body" => p["response"] }])
    client = new_client(script) # no API key at all
    pricing = Conformance.call(client, "pricing.get", {})
    assert_equal false, p["auth"]
    assert_nil script.requests[0].header("Authorization")
    assert script.requests[0].path.end_with?("/pricing")
    assert_matches(pricing, p["expected"])
  end

  FIXTURE["estimates"].each do |c|
    define_method("test_estimate_#{c['name']}") do
      script = TestSupport::Script.new([{ "status" => 200, "headers" => {}, "body" => c["response"] }])
      client = new_client(script, api_key: "fq_should_not_be_sent")
      estimate = Conformance.call(client, "pricing.estimate", c["args"])
      request = script.requests[0]
      assert request.path.end_with?("/pricing/estimate"), request.path
      assert_equal c["expected_query"], request.query
      assert_nil request.header("Authorization")
      assert_matches(estimate, c["expected"])
    end
  end

  FIXTURE["errors"].each do |c|
    define_method("test_error_#{c['name']}") do
      script = TestSupport::Script.new([{ "status" => c["status"], "headers" => {}, "body" => c["response"] }])
      client = new_client(script)
      err = Conformance.catching(client, "pricing.estimate", c["args"])
      assert_equal c["expected_query"], script.requests[0].query
      assert_instance_of FrameQuery.const_get(c["expected"]["error_class"]), err
      assert_equal c["expected"]["param"], err.param
    end
  end
end

class RequestsConformanceTest < Minitest::Test
  include TestSupport::Assertions

  FIXTURE = TestSupport.load("requests.json")
  UUID4 = /\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/

  FIXTURE["cases"].each do |c|
    define_method("test_#{c['name']}") do
      script = TestSupport::Script.new([c["response"]])
      client = new_client(script, api_key: FIXTURE["api_key"], base_url: FIXTURE["base_url"])
      result = Conformance.call(client, c["operation"], c["args"])
      assert_equal 1, script.requests.size
      r = script.requests[0]
      spec = c["request"]
      assert_equal spec["method"], r.method
      assert_equal URI.parse(FIXTURE["base_url"]).path + spec["path"], r.path
      assert_equal spec["query"], r.query
      body = r.body.empty? ? nil : JSON.parse(r.body)
      body_key = body.is_a?(Hash) ? body.delete("idempotencyKey") : nil
      if spec["body"].nil?
        assert_nil body
      else
        assert_equal spec["body"], body
      end
      if spec["auth"]
        assert_equal "Bearer #{FIXTURE['api_key']}", r.header("Authorization")
      else
        assert_nil r.header("Authorization")
      end
      header = r.header("Idempotency-Key")
      case spec["idempotency"]
      when "auto"
        assert_match UUID4, header
        assert_equal header, body_key
      when "explicit"
        assert_equal spec["idempotency_key"], header
        assert_equal spec["idempotency_key"], body_key
      else
        assert_nil header
        assert_nil body_key
      end
      assert r.header("User-Agent").start_with?("framequery-ruby/"), r.header("User-Agent")

      expected = c["expected_result"]
      if result.is_a?(String)
        assert_equal expected["text"], result
      elsif result.is_a?(Array)
        assert_equal 1, expected.size # jobs.scenes -> scenes; webhooks.list_deliveries -> deliveries
        assert_matches(result, expected.values.first)
      else
        assert_matches(result, expected)
      end
    end
  end
end

class RetryConformanceTest < Minitest::Test
  include TestSupport::Assertions

  FIXTURE = TestSupport.load("retry.json")

  def test_defaults_match_constants
    d = FIXTURE["defaults"]
    assert_equal d["max_retries"], FrameQuery::Client::DEFAULT_MAX_RETRIES
    assert_equal d["initial_backoff_seconds"], FrameQuery::Client::INITIAL_BACKOFF
    assert_equal d["max_backoff_seconds"], FrameQuery::Client::MAX_BACKOFF
    assert_equal d["jitter"], FrameQuery::Client::BACKOFF_JITTER
    assert_equal d["max_retry_after_seconds"], FrameQuery::Client::MAX_RETRY_AFTER
  end

  def self.resolve(value, bodies)
    case value
    when String then value.start_with?("$") ? bodies[value[1..]] : value
    when Hash then value.to_h { |k, v| [k, resolve(v, bodies)] }
    else value
    end
  end

  FIXTURE["cases"].each do |c|
    define_method("test_#{c['name']}") do
      responses = c["responses"].map { |r| self.class.resolve(r, FIXTURE["bodies"]) }
      script = TestSupport::Script.new(responses)
      clock = TestSupport::FakeClock.new
      options = (c["client"] || {}).transform_keys(&:to_sym)
      client = new_client(script, clock: clock, api_key: "fq_test", **options)
      result = Conformance.catching(client, c["operation"], c["args"])
      e = c["expected"]
      assert_equal e["attempts"], script.requests.size
      assert_equal e["delays"].size, clock.sleeps.size, "sleeps #{clock.sleeps.inspect}"
      e["delays"].zip(clock.sleeps).each do |window, slept|
        if window.key?("exact")
          assert_in_delta window["exact"], slept, 1e-9
        else
          assert_operator slept, :>=, window["min"] - 1e-9
          assert_operator slept, :<=, window["max"] + 1e-9
        end
      end
      if e["result"] == "ok"
        refute_kind_of Exception, result
      else
        assert_instance_of FrameQuery.const_get(e["result"]["error_class"]), result
        assert_matches(result.code, e["result"]["code"], "code")
        assert_matches(result.retry_after, e["result"]["retry_after"], "retry_after") if e["result"].key?("retry_after")
      end
      if e["same_idempotency_key"]
        keys = script.requests.map { |r| r.header("Idempotency-Key") }.uniq
        assert_equal 1, keys.size
        refute_nil keys.first
        script.requests.each { |r| assert_equal keys.first, JSON.parse(r.body)["idempotencyKey"] }
        assert_equal e["idempotency_key"], keys.first if e.key?("idempotency_key")
      end
    end
  end
end

class TranscriptParsingConformanceTest < Minitest::Test
  include TestSupport::Assertions

  FIXTURE = TestSupport.load("transcript_parsing.json")

  FIXTURE["transcripts"].each do |c|
    define_method("test_transcript_#{c['name']}") do
      transcript = FrameQuery::Transcript.new(c["data"])
      assert_matches(transcript, c["expected"])
      transcript.segments.each do |segment|
        assert_kind_of Float, segment.start_time
        assert_kind_of Float, segment.end_time
      end
    end
  end

  FIXTURE["scenes"].each do |c|
    define_method("test_scenes_#{c['name']}") do
      scenes = c["data"]["scenes"].map { |s| FrameQuery::Scene.new(s) }
      assert_matches(scenes, c["expected"])
      scenes.each { |scene| assert_kind_of Float, scene.start_time }
    end
  end
end

class UploadsConformanceTest < Minitest::Test
  include TestSupport::Assertions

  FIXTURE = TestSupport.load("uploads.json")

  # A binary reader that cannot seek and returns short reads.
  class NonSeekable
    def initialize(data)
      @data = data
      @pos = 0
    end

    def read(length = nil, _outbuf = nil)
      return nil if @pos >= @data.bytesize

      n = [length || @data.bytesize, 97].min
      out = @data.byteslice(@pos, n)
      @pos += out.bytesize
      out
    end
  end

  def source_bytes(size)
    (0...size).map { |i| i % 251 }.pack("C*")
  end

  def make_source(kind, data, dir)
    case kind
    when "path"
      path = File.join(dir, "source.mp4")
      File.binwrite(path, data)
      path
    when "stringio" then StringIO.new(data.dup)
    when "file"
      path = File.join(dir, "file.mp4")
      File.binwrite(path, "0123456#{data}".b)
      file = File.open(path, "rb")
      file.seek(7)
      file
    when "nonseekable" then NonSeekable.new(data)
    when "enumerator" then data.bytes.each_slice(100).map { |slice| slice.pack("C*") }.each
    end
  end

  FIXTURE["cases"].each do |c|
    kinds = c["source"] == "seekable" ? %w[path stringio file] : %w[nonseekable enumerator]
    kinds.each do |kind|
      define_method("test_#{c['name']}_#{kind}") do
        Dir.mktmpdir do |dir|
          data = source_bytes(c["file_size"])
          target = FIXTURE["target"].merge(c["target_override"] || {})
          script = TestSupport::Script.new(c["responses"])
          clock = TestSupport::FakeClock.new
          # The client's key and default headers must never reach storage.
          client = new_client(script, clock: clock, api_key: "fq_leak",
                                      default_headers: { "Authorization" => "Bearer leak", "X-API-Key" => "leak" })
          raw = make_source(kind, data, dir)
          source = FrameQuery::Uploads.open_source(raw)
          assert_equal c["source"] == "seekable", source.seekable?
          progress = []
          error = nil
          begin
            client.send(:uploader).upload(
              target["uploadUrl"], target["resumableUploadUrl"], target["uploadHeaders"], source,
              c["chunk_size"], c["threshold"], ->(sent, total) { progress << [sent, total] }
            )
          rescue FrameQuery::UploadError => e
            error = e
          ensure
            source.close
            raw.close if raw.respond_to?(:close) && raw.is_a?(File)
          end

          expected = c["expected_requests"]
          assert_equal expected.size, script.requests.size, script.requests.map { |r| [r.method, r.url] }.inspect
          script.requests.zip(expected).each_with_index do |(request, spec), i|
            assert_equal spec["method"], request.method, "request #{i}"
            assert_equal spec["url"], request.url, "request #{i}"
            spec["headers"].each { |name, value| assert_equal value, request.header(name), "request #{i}: #{name}" }
            first, last = spec["body"]
            assert_equal data.byteslice(first, last - first), request.body, "request #{i}: body"
            FIXTURE["absent_headers"].each { |name| assert_nil request.header(name), "request #{i}: #{name}" }
            if request.url == FIXTURE["session_url"]
              FIXTURE["session_absent_headers"].each { |name| assert_nil request.header(name), "request #{i}: #{name}" }
            end
            assert request.header("User-Agent").start_with?("framequery-ruby/"), "request #{i}"
          end
          e = c["expected"]
          assert_equal e["sleeps"].size, clock.sleeps.size, "sleeps #{clock.sleeps.inspect}"
          e["sleeps"].zip(clock.sleeps).each do |window, slept|
            assert_operator slept, :>=, window["min"] - 1e-9
            assert_operator slept, :<=, window["max"] + 1e-9
          end
          assert_equal e["progress"], progress
          if e["result"] == "ok"
            assert_nil error
          else
            assert_instance_of FrameQuery.const_get(e["result"]["error_class"]), error
            assert_equal e["result"]["status"], error.status
          end
        end
      end
    end
  end
end

class WebhooksConformanceTest < Minitest::Test
  FIXTURE = TestSupport.load("webhooks.json")

  def test_tolerance_default
    assert_equal FIXTURE["tolerance_seconds"], FrameQuery::Webhooks::DEFAULT_TOLERANCE
  end

  FIXTURE["cases"].each do |c|
    %w[module module_binary client].each do |via|
      define_method("test_#{c['name']}_#{via}") do
        payload = c["payload"]
        headers = c["headers"]
        secret = c["secret"]
        now = c["now"]
        verify, unwrap =
          case via
          when "module"
            [-> { FrameQuery::Webhooks.verify(payload, headers, secret, now: now) },
             -> { FrameQuery::Webhooks.unwrap(payload, headers, secret, now: now) }]
          when "module_binary"
            [-> { FrameQuery::Webhooks.verify(payload.b, headers, secret, now: now) },
             -> { FrameQuery::Webhooks.unwrap(payload.b, headers, secret, now: now) }]
          else
            client = FrameQuery::Client.new(webhook_secret: secret) # no API key needed
            [-> { client.webhooks.verify(payload, headers, now: now) },
             -> { client.webhooks.unwrap(payload, headers, now: now) }]
          end
        e = c["expected"]
        if e["valid"]
          assert_nil verify.call
          event = unwrap.call
          assert_equal e["event_type"], event.type
          assert_equal e["event_id"], event.id
          assert_equal e["job_id"], event.data.job_id
        else
          [verify, unwrap].each do |fn|
            err = assert_raises(FrameQuery::WebhookVerificationError) { fn.call }
            assert_equal e["reason"], err.reason
          end
        end
      end
    end
  end
end
