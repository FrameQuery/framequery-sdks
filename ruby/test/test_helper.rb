# frozen_string_literal: true

$LOAD_PATH.unshift(File.expand_path("../lib", __dir__))

%w[FRAMEQUERY_API_KEY FRAMEQUERY_BASE_URL FRAMEQUERY_WEBHOOK_SECRET FRAMEQUERY_LOG].each { |name| ENV.delete(name) }

require "framequery"
require "json"
require "minitest/autorun"
require "stringio"
require "tmpdir"
require "uri"

# Shared test plumbing: fixtures, a scripted transport, a fake clock and fixture matching.
module TestSupport
  CONFORMANCE_DIR = File.expand_path("../../conformance", __dir__)

  def self.load(name)
    JSON.parse(File.read(File.join(CONFORMANCE_DIR, name), encoding: "UTF-8"))
  end

  # One recorded request.
  Recorded = Struct.new(:method, :url, :headers, :body, keyword_init: true) do
    def header(name)
      headers.each { |k, v| return v if k.to_s.casecmp?(name) }
      nil
    end

    def query
      URI.decode_www_form(URI.parse(url).query.to_s).to_h
    end

    def path
      URI.parse(url).path
    end
  end

  # A transport that serves canned responses in order and records every request. A response is
  # {"status", "headers", "body"} (body = JSON value or text), or {"network_error" => true} /
  # {"timeout" => true}.
  class Script
    attr_reader :requests

    def initialize(responses)
      @responses = responses.dup
      @requests = []
    end

    def call(request)
      body =
        if request.body
          request.body.dup.b
        elsif request.body_stream
          read_all(request.body_stream)
        else
          String.new(encoding: Encoding::BINARY)
        end
      @requests << Recorded.new(method: request.method, url: request.url, headers: request.headers.dup, body: body)
      raise "unexpected request: #{request.method} #{request.url}" if @responses.empty?

      r = @responses.shift
      raise FrameQuery::TransportError, "connection refused" if r["network_error"]
      raise FrameQuery::TransportError.new("timed out", timeout: true) if r["timeout"]

      headers = (r["headers"] || {}).to_h { |k, v| [k.downcase, v.to_s] }
      content =
        case r["body"]
        when nil then ""
        when String then r["body"]
        else
          headers["content-type"] ||= "application/json"
          JSON.generate(r["body"])
        end
      FrameQuery::HTTPResponse.new(status: r["status"], headers: headers, body: content)
    end

    private

    def read_all(stream)
      out = String.new(encoding: Encoding::BINARY)
      while (chunk = stream.read(16 * 1024))
        out << chunk.b
      end
      out
    end
  end

  # Starts at 0 and only advances inside sleep.
  class FakeClock
    attr_reader :sleeps

    def initialize
      @now = 0.0
      @sleeps = []
    end

    def now
      @now
    end

    def sleep(seconds)
      @sleeps << seconds
      @now += seconds
    end

    def rand
      Random.rand
    end

    def time
      Time.at(1_760_000_000 + @now)
    end
  end

  def self.ok(data)
    { "status" => 200, "headers" => {}, "body" => { "data" => data, "requestId" => "req_test" } }
  end

  # Assertions shared by the suites.
  module Assertions
    # +expected+ lists snake_case fields (nested) that +actual+ must match. Hashes in +actual+
    # (metadata, links, headers) are compared by key, never converted.
    def assert_matches(actual, expected, path = "result")
      case expected
      when Hash
        refute_nil actual, "#{path}: expected an object, got nil"
        expected.each do |key, value|
          sub =
            if actual.is_a?(Hash)
              assert actual.key?(key), "#{path}.#{key}: missing (have #{actual.keys})"
              actual[key]
            else
              assert actual.respond_to?(key), "#{path}.#{key}: no such attribute on #{actual.class}"
              actual.public_send(key)
            end
          assert_matches(sub, value, "#{path}.#{key}")
        end
      when Array
        assert_kind_of Array, actual, path
        assert_equal expected.size, actual.size, "#{path}: #{actual.inspect}"
        expected.each_with_index { |e, i| assert_matches(actual[i], e, "#{path}[#{i}]") }
      when Numeric
        assert_kind_of Numeric, actual, path
        assert_in_delta expected, actual, 1e-9, path
      when nil
        assert_nil actual, path
      else
        assert_equal expected, actual, path
      end
    end

    def new_client(script, clock: TestSupport::FakeClock.new, **options)
      FrameQuery::Client.new(transport: script, clock: clock, **options)
    end
  end
end
