# frozen_string_literal: true

require "net/http"
require "openssl"
require "rbconfig"
require "uri"

module FrameQuery
  USER_AGENT = "framequery-ruby/#{VERSION} (ruby #{RUBY_VERSION}; #{RbConfig::CONFIG['host_os']})".freeze

  # One HTTP request. +body+ is a String or nil; +body_stream+ an object with #read for streamed
  # bodies (its length, when known, is in the Content-Length header). Headers are sent as given.
  HTTPRequest = Struct.new(:method, :url, :headers, :body, :body_stream, :timeout, keyword_init: true)

  # One HTTP response. +headers+ has lower-case names; +body+ is a String.
  HTTPResponse = Struct.new(:status, :headers, :body, keyword_init: true)

  # Raised by a transport when no response arrived.
  class TransportError < StandardError
    attr_reader :timeout

    def initialize(message, timeout: false)
      super(message)
      @timeout = timeout
    end
  end

  # The default transport: one Net::HTTP connection per request. It never follows redirects or
  # retries on its own, keeps no cookies and sends only the headers it is given (plus Net::HTTP's
  # Host, Accept and Accept-Encoding), so nothing leaks to cloud storage. Proxies come from the
  # usual environment.
  class NetHTTPTransport
    # A request that never invents a Content-Type: Net::HTTP would otherwise send
    # application/x-www-form-urlencoded with every body, which breaks signed uploads.
    class RawRequest < Net::HTTPGenericRequest
      def initialize(method, path, headers)
        super(method, %w[POST PUT PATCH].include?(method), method != "HEAD", path, headers)
      end

      private

      def supply_default_content_type; end
    end

    CONNECTION_ERRORS = [
      SocketError, SystemCallError, IOError, OpenSSL::SSL::SSLError, Net::ProtocolError,
      Net::HTTPBadResponse, Net::HTTPHeaderSyntaxError
    ].tap { |list| list << Zlib::Error if defined?(Zlib::Error) }.freeze

    def call(request)
      uri = URI.parse(request.url)
      http = Net::HTTP.new(uri.hostname, uri.port) # hostname: IPv6 literals without brackets
      http.use_ssl = uri.scheme == "https"
      # Net::HTTP would otherwise re-send idempotent requests once on its own, replaying a body
      # stream that is already consumed; the SDK's retry policy decides every retry instead.
      http.max_retries = 0
      http.open_timeout = request.timeout
      http.read_timeout = request.timeout
      http.write_timeout = request.timeout
      raw = RawRequest.new(request.method, uri.request_uri, request.headers)
      if request.body
        raw.body = request.body
      elsif request.body_stream
        raw.body_stream = request.body_stream
      end
      response = http.start { |conn| conn.request(raw) }
      headers = {}
      response.each_header { |name, value| headers[name] = value }
      HTTPResponse.new(status: response.code.to_i, headers: headers, body: response.body.to_s)
    rescue Timeout::Error => e
      raise TransportError.new("#{e.class}: #{e.message}", timeout: true)
    rescue *CONNECTION_ERRORS => e
      raise TransportError.new("#{e.class}: #{e.message}")
    end
  end

  # Monotonic time, sleeping and jitter (the test suite swaps in a fake clock).
  class SystemClock
    def now
      Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end

    def sleep(seconds)
      Kernel.sleep(seconds) if seconds.positive?
    end

    def rand
      Random.rand
    end

    def time
      Time.now
    end
  end

  # A minimal stderr logger for FRAMEQUERY_LOG (no dependency on the logger gem).
  class StderrLogger
    LEVELS = { "debug" => 0, "info" => 1, "warn" => 2, "warning" => 2, "error" => 3 }.freeze

    def self.from_env
      level = LEVELS[ENV.fetch("FRAMEQUERY_LOG", "").strip.downcase]
      level ? new(level) : nil
    end

    def initialize(level)
      @level = level
    end

    def debug(message) = log(0, "DEBUG", message)
    def info(message) = log(1, "INFO", message)
    def warn(message) = log(2, "WARN", message)
    def error(message) = log(3, "ERROR", message)

    private

    def log(level, name, message)
      $stderr.puts("[framequery] #{name} #{message}") if level >= @level
    end
  end
end
